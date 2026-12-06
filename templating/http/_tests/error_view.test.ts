import { fileURLToPath } from 'node:url'

import {
  Catch,
  Controller,
  ErrHTTPNotFound,
  Get,
  createWebApplication,
  type ActionResult,
  type ErrorHandler,
  type IContext,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import handlebars from 'handlebars'
import { afterEach, describe, it, expect } from 'vitest'

import type { TemplatingBuilder } from '../../builder.js'
import { handlebarsEngine } from '../../engines/handlebars.js'
import { Templating } from '../../feature.js'
import { fileLoader } from '../../fs/fs.js'
import { View } from '../http.js'

// An error handler, like a controller handler, may RETURN a View() which the framework renders as HTML.
// This exercises View() on the error-handling path.

const templatesRoot = fileURLToPath(new URL('./_testdata/templates', import.meta.url))

// Every application a case builds is closed after it, whether or not it got as far as `bootstrap()`.
const opened: { close(): Promise<unknown> }[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(app => app.close()))
})

function viewApp() {
  const app = createWebApplication({ adapter: node() }).install(
    Templating((t: TemplatingBuilder) =>
      t.add(e => e.engine(handlebarsEngine(handlebars)).loader(fileLoader(templatesRoot))),
    ),
  )
  opened.push(app)

  return app
}

class ErrReturnView extends Error {}

@Catch(ErrReturnView)
class ReturnViewHandler implements ErrorHandler<ErrReturnView> {
  handle(ctx: IContext, error: ErrReturnView): ActionResult {
    ctx.status(404)
    return View('message', { message: error.message })
  }
}

@Catch(ErrHTTPNotFound)
class NotFoundViewHandler implements ErrorHandler<ErrHTTPNotFound> {
  handle(ctx: IContext, error: ErrHTTPNotFound): ActionResult {
    ctx.status(404)
    return View('message', { message: 'gone' })
  }
}

@Controller('/err-return-view')
class ErrReturnController {
  @Get('/view')
  view(): ActionResult {
    throw new ErrReturnView('as html')
  }
}

void [ErrReturnController]

describe('error handler returning a View()', () => {
  it('renders a returned View() as HTML', async () => {
    const app = viewApp().errorHandling(e => e.globalHandlers(ReturnViewHandler))
    await app.bootstrap()

    const res = await app.request('/err-return-view/view')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<p class="err">as html</p>\n')
  })

  it('renders a returned View() for a request no route matched', async () => {
    const app = viewApp().errorHandling(e => e.globalHandlers(NotFoundViewHandler))
    await app.bootstrap()

    const res = await app.request('/no-such-route')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<p class="err">gone</p>\n')
  })
})
