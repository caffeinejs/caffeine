import { fileURLToPath } from 'node:url'

import { Controller, Get, createWebApplication as newWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import ejs from 'ejs'
import handlebars from 'handlebars'
import { afterEach, describe, expect, it } from 'vitest'

import type { TemplateEngineBuilder, TemplatingBuilder } from '../../builder.js'
import { ejsEngine } from '../../engines/ejs.js'
import { handlebarsEngine } from '../../engines/handlebars.js'
import { Templating } from '../../feature.js'
import { fileLoader } from '../../fs/fs.js'
import { View } from '../http.js'

const templatesRoot = fileURLToPath(new URL('./_testdata/templates', import.meta.url))
const ejsRoot = fileURLToPath(new URL('./_testdata/templates-ejs', import.meta.url))

// Every application a case builds is closed after it, whether or not it got as far as `bootstrap()`.
const opened: { close(): Promise<unknown> }[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(app => app.close()))
})

const hbs = (e: TemplateEngineBuilder) => e.engine(handlebarsEngine(handlebars)).loader(fileLoader(templatesRoot))

function viewApp(configure = (t: TemplatingBuilder) => t.add(hbs)) {
  const app = newWebApplication({ adapter: node() }).install(Templating(configure))
  opened.push(app)

  return app
}

describe('view feature', () => {
  it('renders a view with its model', async () => {
    @Controller('/view-model')
    class ModelController {
      @Get('/show')
      show() {
        return View('hello', { name: 'Ada' })
      }
    }

    void [ModelController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-model/show')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<h1>Hello Ada</h1>\n')
  })

  it('renders a view without a model', async () => {
    @Controller('/view-plain')
    class PlainController {
      @Get('/show')
      show() {
        return View('plain')
      }
    }

    void [PlainController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-plain/show')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<p>Static page, no model</p>\n')
  })

  it('merges defaultContext into the rendered model', async () => {
    @Controller('/view-context')
    class ContextController {
      @Get('/show')
      show() {
        return View('site')
      }
    }

    void [ContextController]

    const app = viewApp(t => t.add(e => hbs(e).defaultContext({ site: 'Caffeine' })))
    await app.bootstrap()

    const res = await app.request('/view-context/show')

    expect(await res.text()).toBe('<footer>Caffeine</footer>\n')
  })

  it('resolves a namespaced template name against a single root', async () => {
    @Controller('/view-namespaced')
    class NamespacedController {
      @Get('/show')
      show() {
        return View('nested/deep', { name: 'Nested' })
      }
    }

    void [NamespacedController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-namespaced/show')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<article>Deeply Nested: Nested</article>\n')
  })

  it('renders a view returned from an async handler', async () => {
    @Controller('/view-async')
    class AsyncController {
      @Get('/show')
      async show() {
        return View('hello', { name: 'Grace' })
      }
    }

    void [AsyncController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-async/show')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<h1>Hello Grace</h1>\n')
  })

  it('applies a per-render layout override', async () => {
    @Controller('/view-layout')
    class LayoutController {
      @Get('/show')
      show() {
        return View('plain', {}, { layout: 'layout-alt' })
      }
    }

    void [LayoutController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-layout/show')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('[ALT]<p>Static page, no model</p>\n[/ALT]\n')
  })

  it('leaves non-view handlers untouched (still JSON) when Templating() is installed', async () => {
    @Controller('/view-json')
    class JsonController {
      @Get('/show')
      show() {
        return { ok: true }
      }
    }

    void [JsonController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/view-json/show')

    expect(res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('errors when a handler returns View() and Templating() is not installed', async () => {
    @Controller('/view-unconfigured')
    class UnconfiguredController {
      @Get('/show')
      show() {
        return View('hello', { name: 'Nobody' })
      }
    }

    void [UnconfiguredController]

    const app = newWebApplication({ adapter: node() })
    opened.push(app)
    await app.bootstrap()

    const res = await app.request('/view-unconfigured/show')

    expect(res.status).toBe(500)
  })

  it('errors when an async handler returns View() and Templating() is not installed', async () => {
    @Controller('/view-unconfigured-async')
    class UnconfiguredAsyncController {
      @Get('/show')
      async show() {
        return View('hello', { name: 'Nobody' })
      }
    }

    void [UnconfiguredAsyncController]

    const app = newWebApplication({ adapter: node() })
    opened.push(app)
    await app.bootstrap()

    const res = await app.request('/view-unconfigured-async/show')

    expect(res.status).toBe(500)
  })

  it('renders each response with its own engine when multiple engines are registered', async () => {
    @Controller('/multi')
    class MultiController {
      // The default engine (handlebars).
      @Get('/hbs')
      hbs() {
        return View('hello', { name: 'Ada' })
      }

      // The engine named "ejs", selected via View options.engine.
      @Get('/ejs')
      ejs() {
        return View('page', { text: 'hi' }, { engine: 'ejs' })
      }
    }

    void [MultiController]

    const app = viewApp(t => t.add(hbs).add('ejs', e => e.engine(ejsEngine(ejs)).loader(fileLoader(ejsRoot))))
    await app.bootstrap()

    const hbsRes = await app.request('/multi/hbs')
    const ejsRes = await app.request('/multi/ejs')

    expect(hbsRes.status).toBe(200)
    expect(await hbsRes.text()).toBe('<h1>Hello Ada</h1>\n')

    expect(ejsRes.status).toBe(200)
    expect(await ejsRes.text()).toBe('<p>EJS says hi</p>\n')
  })

  it('selects a named registration of the same engine (distinct layout) via View options.engine', async () => {
    @Controller('/same-engine')
    class SameEngineController {
      // Default handlebars — no layout.
      @Get('/plain')
      plain() {
        return View('plain')
      }

      // The registration named "alt" wraps the alt layout.
      @Get('/alt')
      alt() {
        return View('plain', {}, { engine: 'alt' })
      }
    }

    void [SameEngineController]

    const app = viewApp(t => t.add(hbs).add('alt', e => hbs(e).layout('layout-alt')))
    await app.bootstrap()

    const plain = await app.request('/same-engine/plain')
    const alt = await app.request('/same-engine/alt')

    expect(await plain.text()).toBe('<p>Static page, no model</p>\n')
    expect(await alt.text()).toBe('[ALT]<p>Static page, no model</p>\n[/ALT]\n')
  })

  it('errors when a handler selects an engine that was never registered', async () => {
    @Controller('/multi-missing')
    class MissingEngineController {
      @Get('/show')
      show() {
        return View('hello', { name: 'Ada' }, { engine: 'nope' })
      }
    }

    void [MissingEngineController]

    const app = viewApp()
    await app.bootstrap()

    const res = await app.request('/multi-missing/show')

    expect(res.status).toBe(500)
  })
})
