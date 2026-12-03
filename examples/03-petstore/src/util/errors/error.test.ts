import { $t } from '@caffeinejs/application/schema'
import { html } from '@caffeinejs/html'
import {
  Catch,
  CatchWith,
  type IContext,
  Controller,
  ErrHTTPConflict,
  ErrHTTPNotFound,
  ErrHTTPUnauthorized,
  ErrorHandler,
  Get,
  Post,
  Schema,
  type ActionResult,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { describe, it, expect } from 'vitest'

import { FallbackErrorHandler, HTTPErrorHandler, type ErrorBody } from './error.handlers.js'

// A throwing controller exercising each error path the enrolled handlers cover.
@Controller('/things')
class ThingsController {
  @Get('/', p => [p.query()])
  @Schema({ querystring: $t.Object({ n: $t.Optional($t.Integer()) }) })
  list(query: object): ActionResult {
    return query
  }

  @Post('/', p => [p.body()])
  @Schema({ body: $t.Object({ name: $t.String() }) })
  create(body: object): ActionResult {
    return body
  }

  @Get('/boom')
  boom(): ActionResult {
    throw new Error('kaboom')
  }

  @Get('/denied')
  denied(): ActionResult {
    throw new ErrHTTPUnauthorized('Invalid credentials')
  }

  @Get('/busy')
  busy(): ActionResult {
    throw new ErrHTTPConflict('Cannot accept the request: it is still being processed', {
      headers: { 'retry-after': '1' },
    })
  }

  @Get('/:id', p => [p.param('id')])
  get(id: string): ActionResult {
    throw new ErrHTTPNotFound(`The requested thing with ID "${id}" was not found`)
  }
}
void [ThingsController]

// A controller that opts out of the application-wide rendering for 404s only. The handler is never
// enrolled, so it does not compete with HTTPErrorHandler, and is attached with @CatchWith — which takes
// precedence over the enrolled handler for this controller alone.
@Catch(ErrHTTPNotFound)
class SilentNotFoundHandler implements ErrorHandler<ErrHTTPNotFound> {
  async handle(ctx: IContext, _err: ErrHTTPNotFound): Promise<void> {
    ctx.status(404).body({ found: false })
  }
}
void [SilentNotFoundHandler]

@CatchWith(SilentNotFoundHandler)
@Controller('/gadgets')
class GadgetsController {
  @Get('/:id', p => [p.param('id')])
  get(id: string): ActionResult {
    throw new ErrHTTPNotFound(`No gadget "${id}"`)
  }

  @Get('/boom')
  boom(): ActionResult {
    throw new Error('kaboom')
  }
}
void [GadgetsController]

async function buildApp() {
  const app = createWebApplication({ adapter: node() })
    .errorHandling(e => e.globalHandlers(HTTPErrorHandler, FallbackErrorHandler))
    .use(html())
  await app.bootstrap()

  return app
}

describe('error handling', () => {
  it('renders a thrown ErrHTTPNotFound as a 404 { code, message }', async () => {
    const app = await buildApp()

    const res = await app.request('/things/abc')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'The requested thing with ID "abc" was not found',
    })
  })

  it('keeps the headers a thrown ErrHTTP carries, such as Retry-After, so a client knows when to come back', async () => {
    const app = await buildApp()

    const res = await app.request('/things/busy')

    expect(res.status).toBe(409)
    expect(res.headers.get('retry-after')).toBe('1')
    expect(await res.json()).toEqual({
      code: 'CONFLICT',
      message: 'Cannot accept the request: it is still being processed',
    })
  })

  it('renders a body-validation failure as 422 with a field error list', async () => {
    const app = await buildApp()

    const res = await app.request('/things', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(422)
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = (await res.json()) as ErrorBody
    expect(body.code).toBe('VALIDATION_ERROR')
    expect(body.errors).toEqual([{ field: 'name', message: expect.any(String) }])
  })

  it('renders a querystring-validation failure as 400 without a field list', async () => {
    const app = await buildApp()

    const res = await app.request('/things?n=not-a-number')

    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = (await res.json()) as ErrorBody
    expect(body.code).toBe('BAD_REQUEST')
    expect(body).not.toHaveProperty('errors')
  })

  it('renders a thrown ErrHTTPUnauthorized as a 401 { code, message }', async () => {
    const app = await buildApp()

    const res = await app.request('/things/denied')

    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({
      code: 'UNAUTHORIZED',
      message: 'Invalid credentials',
    })
  })

  it('renders an unexpected error as a 500 INTERNAL_ERROR', async () => {
    const app = await buildApp()

    const res = await app.request('/things/boom')

    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(((await res.json()) as ErrorBody).code).toBe('INTERNAL_ERROR')
  })

  it('renders an HTML error page when the client accepts text/html', async () => {
    const app = await buildApp()

    const res = await app.request('/things/abc', {
      headers: { accept: 'text/html' },
    })

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('text/html')
    const page = await res.text()
    expect(page).toContain('Error 404')
    // `@kitajs/html` escapes nothing unless a node says `safe`, and the error page says it on every value it
    // renders — so the double quotes around the id come back escaped ("abc" → &#34;abc&#34;).
    expect(page).toContain('The requested thing with ID &#34;abc&#34; was not found')
  })

  it('lets a controller override the global 404 rendering with @CatchWith', async () => {
    const app = await buildApp()

    const res = await app.request('/gadgets/abc')

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ found: false })
  })

  it('still falls back to the global handler for types the @CatchWith handler does not cover', async () => {
    const app = await buildApp()

    const res = await app.request('/gadgets/boom')

    expect(res.status).toBe(500)
    expect(((await res.json()) as ErrorBody).code).toBe('INTERNAL_ERROR')
  })
})
