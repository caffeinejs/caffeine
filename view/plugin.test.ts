import { fileURLToPath } from 'node:url'

import { FeatureBuilder, kFeatureName } from '@caffeinejs/application'
import {
  Catch,
  Router,
  createWebApplication as newWebApplication,
  type ActionResult,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Templating, handlebarsEngine, type TemplateEngineBuilder } from '@caffeinejs/templating'
import { fileLoader } from '@caffeinejs/templating/fs'
import handlebars from 'handlebars'
import { afterEach, describe, expect, it } from 'vitest'

import { View, view } from './index.js'

const templatesRoot = fileURLToPath(new URL('./_tests/_testdata/templates', import.meta.url))

// Every application a case builds is closed after it, whether or not it got as far as `bootstrap()`.
const opened: { close(): Promise<unknown> }[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(app => app.close()))
})

function createWebApplication() {
  const app = newWebApplication({ adapter: node() })
  opened.push(app)

  return app
}

const hbs = (e: TemplateEngineBuilder) => e.engine(handlebarsEngine(handlebars)).loader(fileLoader(templatesRoot))

class ErrBoom extends Error {}

@Catch(ErrBoom)
class BoomHandler {
  handle(ctx: IContext): ActionResult {
    ctx.status(503)
    return View('message', { message: 'boom' })
  }
}

describe('view()', () => {
  it('fails start-up without the Templating() feature', async () => {
    const app = createWebApplication().use(view())

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_FEATURE_NOT_INSTALLED' })
  })

  it('fails start-up with a configuration error when a feature named "templating" bound no Templates', async () => {
    class OtherTemplating extends FeatureBuilder {
      readonly [kFeatureName] = 'templating'
    }
    const app = createWebApplication().install(new OtherTemplating()).use(view())

    await expect(app.bootstrap()).rejects.toMatchObject({
      code: 'ERR_CONFIGURATION',
      message: expect.stringContaining('Cannot register view(): the "templating" feature bound no Templates'),
    })
  })

  it('covers only the routes of the router it is registered on', async () => {
    const app = createWebApplication()
      .install(Templating(t => t.add(hbs)))
      .mount(
        new Router('/in')
          .use(view())
          .get('/')
          .handler(() => View('plain')),
        new Router('/out').get('/').handler(() => View('plain')),
      )
    await app.bootstrap()

    const inside = await app.request('/in')
    const outside = await app.request('/out')

    expect(inside.status).toBe(200)
    expect(await inside.text()).toBe('<p>Static page, no model</p>\n')
    expect(outside.status).toBe(500)
  })

  it('reaches an error handler that returns a View(), for an error raised before routing', async () => {
    const app = createWebApplication()
      .install(Templating(t => t.add(hbs)))
      .hook('onRequest', () => {
        throw new ErrBoom()
      })
      .use(view())
      .errorHandling(e => e.globalHandlers(BoomHandler))
    await app.bootstrap()

    const res = await app.request('/anything')

    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<p class="err">boom</p>\n')
  })
})
