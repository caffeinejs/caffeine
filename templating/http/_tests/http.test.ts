import { fileURLToPath } from 'node:url'

import {
  Catch,
  ErrConfiguration,
  ErrHTTPBadRequest,
  ErrHTTPNotFound,
  ErrHTTPServiceUnavailable,
  Router,
  createWebApplication as newWebApplication,
  type ActionResult,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import handlebars from 'handlebars'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TemplateEngineBuilder, TemplatingBuilder } from '../../builder.js'
import { handlebarsEngine } from '../../engines/handlebars.js'
import { Templating } from '../../feature.js'
import { fileLoader } from '../../fs/fs.js'
import { View, viewLocals } from '../http.js'

const templatesRoot = fileURLToPath(new URL('./_testdata/templates', import.meta.url))
const markdownRoot = fileURLToPath(new URL('./_testdata/markdown', import.meta.url))

// Every application a case builds is closed after it, whether or not it got as far as `bootstrap()`.
const opened: { close(): Promise<unknown> }[] = []

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(opened.splice(0).map(app => app.close()))
})

const hbs = (e: TemplateEngineBuilder) => e.engine(handlebarsEngine(handlebars)).loader(fileLoader(templatesRoot))

// Markdown is not HTML: the values go in unescaped, and a template name without an extension resolves to `.md`.
const markdown = (e: TemplateEngineBuilder) =>
  e
    .engine(handlebarsEngine(handlebars, { compile: { noEscape: true } }))
    .extension('md')
    .loader(fileLoader(markdownRoot))

function viewApp(configure = (t: TemplatingBuilder) => t.add(hbs)) {
  const app = newWebApplication({ adapter: node() }).install(Templating(configure))
  opened.push(app)

  return app
}

@Catch(ErrHTTPBadRequest)
class BadRequestView {
  handle(ctx: IContext): ActionResult {
    ctx.status(400)
    return View('message', { message: 'bad' })
  }
}

@Catch(ErrHTTPNotFound)
class NotFoundMarkdown {
  handle(ctx: IContext): ActionResult {
    ctx.status(404).header('content-type', 'text/markdown; charset=utf-8')
    return View('not-found', { message: 'No page here, see <https://example.com> & retry.' }, { engine: 'markdown' })
  }
}

@Catch(ErrConfiguration)
class ConfigurationProbe {
  handle(ctx: IContext, error: ErrConfiguration): ActionResult {
    ctx.status(500)
    return { code: error.code, first: error.message.split('\n')[0] }
  }
}

describe('View()', () => {
  it('answers text/html with the utf-8 charset', async () => {
    const app = viewApp().mount(new Router('/v').get('/plain').handler(() => View('plain')))
    await app.bootstrap()

    const res = await app.request('/v/plain')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<p>Static page, no model</p>\n')
  })

  it('keeps a content type the handler already set', async () => {
    const app = viewApp().mount(
      new Router('/v').get('/xhtml').handler(ctx => {
        ctx.header('content-type', 'application/xhtml+xml')
        return View('plain')
      }),
    )
    await app.bootstrap()

    const res = await app.request('/v/xhtml')

    expect(res.headers.get('content-type')).toBe('application/xhtml+xml')
  })

  it('answers a markdown template with the markdown content type the handler set, values unescaped', async () => {
    const app = viewApp(t => t.add(hbs).add('markdown', markdown)).mount(
      new Router('/v').get('/release').handler(ctx => {
        ctx.header('content-type', 'text/markdown; charset=utf-8')
        return View(
          'release',
          { version: '1.2.0', notes: ['Fix `a < b` & `c > d`', 'Add **bold** notes'] },
          { engine: 'markdown' },
        )
      }),
    )
    await app.bootstrap()

    const res = await app.request('/v/release')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await res.text()).toBe('# Release 1.2.0\n\n- Fix `a < b` & `c > d`\n- Add **bold** notes\n')
  })

  it('answers a markdown template an error handler returns, with the status and content type it set', async () => {
    const app = viewApp(t => t.add(hbs).add('markdown', markdown)).errorHandling(e =>
      e.globalHandlers(NotFoundMarkdown),
    )
    await app.bootstrap()

    const res = await app.request('/missing')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await res.text()).toBe('# Not found\n\nNo page here, see <https://example.com> & retry.\n')
  })

  it('gives the model priority over the locals, and the locals over the default context', async () => {
    const app = viewApp(t => t.add(e => hbs(e).defaultContext({ site: 'Default' })))
      .onRequest(ctx => {
        viewLocals(ctx).site = 'Local'
      })
      .mount(
        new Router('/v')
          .get('/site')
          .handler(() => View('site'))
          .get('/model')
          .handler(() => View('site', { site: 'Model' })),
      )
    await app.bootstrap()

    expect(await (await app.request('/v/site')).text()).toBe('<footer>Local</footer>\n')
    expect(await (await app.request('/v/model')).text()).toBe('<footer>Model</footer>\n')
  })

  it('hands every viewLocals() call in one request the same locals', async () => {
    const app = viewApp()
      .onRequest(ctx => {
        viewLocals(ctx).name = 'Ada'
      })
      .onRequest(ctx => {
        const locals = viewLocals(ctx)
        locals.name = `${String(locals.name)} Lovelace`
      })
      .mount(new Router('/v').get('/hello').handler(() => View('hello')))
    await app.bootstrap()

    expect(await (await app.request('/v/hello')).text()).toBe('<h1>Hello Ada Lovelace</h1>\n')
  })

  it("renders the engine's layout, and none when the render passes layout: false", async () => {
    const app = viewApp(t => t.add(e => hbs(e).layout('layout-alt'))).mount(
      new Router('/v')
        .get('/layout')
        .handler(() => View('plain'))
        .get('/bare')
        .handler(() => View('plain', {}, { layout: false })),
    )
    await app.bootstrap()

    expect(await (await app.request('/v/layout')).text()).toBe('[ALT]<p>Static page, no model</p>\n[/ALT]\n')
    expect(await (await app.request('/v/bare')).text()).toBe('<p>Static page, no model</p>\n')
  })

  it("runs the engine's transform, unless the route sets view.transform to false", async () => {
    const app = viewApp(t => t.add(e => hbs(e).transform(s => s.toUpperCase()))).mount(
      new Router('/v')
        .get('/on')
        .handler(() => View('plain'))
        .get('/off')
        .config({ view: { transform: false } })
        .handler(() => View('plain')),
    )
    await app.bootstrap()

    expect(await (await app.request('/v/on')).text()).toBe('<P>STATIC PAGE, NO MODEL</P>\n')
    expect(await (await app.request('/v/off')).text()).toBe('<p>Static page, no model</p>\n')
  })

  it('answers 500, not text/html, for a template that does not exist', async () => {
    const app = viewApp().mount(new Router('/v').get('/nope').handler(() => View('nope')))
    await app.bootstrap()

    const res = await app.request('/v/nope')

    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).not.toMatch(/^text\/html/)
  })

  it('renders a View() an error handler returns for a request refused before routing', async () => {
    const app = viewApp().errorHandling(e => e.globalHandlers(BadRequestView))
    await app.bootstrap()

    const res = await app.request('/%')

    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<p class="err">bad</p>\n')
  })

  // The view and the answer to its route's timeout share one response: a late view must not give its type to the other.
  it('leaves the content type of the answer to a timeout alone when the view renders late', async () => {
    const answering = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const page = Promise.withResolvers<string>()

    @Catch(ErrHTTPServiceUnavailable)
    class PlainTimeout {
      async handle(ctx: IContext): Promise<string> {
        answering.resolve()
        await held.promise
        ctx.status(503)
        return 'too slow'
      }
    }

    const late = new Router('/v').catchBy([PlainTimeout])
    late
      .get('/late')
      .timeout(1 * Second)
      .handler(() => View('late'))
    const app = viewApp(t => t.add(e => e.extension('html').loader({ load: () => () => page.promise }))).mount(late)
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = Promise.resolve(app.request('/v/late'))
    await vi.advanceTimersByTimeAsync(1 * Second)
    await answering.promise
    page.resolve('<p>late</p>')
    // One turn drains every reaction to the view rendering, all of them microtasks of this in-process request.
    await new Promise(resolve => setImmediate(resolve))
    held.resolve()
    const res = await pending

    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('too slow')
  })

  it('answers text/html for a View() an error handler answers a timeout with', async () => {
    const never = Promise.withResolvers<string>()

    @Catch(ErrHTTPServiceUnavailable)
    class TimeoutView {
      handle(ctx: IContext): ActionResult {
        ctx.status(503)
        return View('message', { message: 'too slow' })
      }
    }

    const late = new Router('/v').catchBy([TimeoutView])
    late
      .get('/timeout')
      .timeout(1 * Second)
      .handler(() => never.promise)
    const app = viewApp().mount(late)
    await app.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = Promise.resolve(app.request('/v/timeout'))
    await vi.advanceTimersByTimeAsync(1 * Second)
    const res = await pending

    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<p class="err">too slow</p>\n')
  })

  it('answers a configuration error naming the view when Templating() is not installed', async () => {
    const app = newWebApplication({ adapter: node() })
    opened.push(app)
    app
      .errorHandling(e => e.globalHandlers(ConfigurationProbe))
      .mount(new Router('/v').get('/plain').handler(() => View('plain')))
    await app.bootstrap()

    const res = await app.request('/v/plain')

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      code: 'ERR_CONFIGURATION',
      first: 'Cannot render view "plain": no Templates is bound',
    })
  })
})
