import { CaffeineIoC } from '@caffeinejs/di'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Args, Controller, Get, Post } from '../../decorators/index.js'
import { HMACCookieSigner } from '../cookie/signer.js'
import { ErrConfiguration } from '../error/common.js'
import { $p } from '../routing/picker.js'
import type { Context } from './context.js'
import { engineCompilers, portOf } from './parameters.js'

@Controller('/picks')
class Picks {
  @Get('/:id')
  @Args([$p.param('id'), $p.query('q'), $p.header('x-h'), $p.method(), $p.url(), $p.path(), $p.context()])
  all(id: string, q: unknown, h: string, method: string, url: string, path: string, ctx: IContext): object {
    return { id, q, h, method, url, path, isContext: ctx.req.url === url }
  }

  @Get('/port/host')
  @Args([$p.port()])
  port(port: number | null): object {
    return { port }
  }

  @Get('/address/in')
  @Args([$p.address()])
  address(address: string | undefined): object {
    return { address: address ?? null }
  }

  @Get('/user/none')
  @Args([$p.user()])
  user(user: unknown): object {
    return { user }
  }

  @Post('/body/json')
  @Args([$p.body()])
  body(body: unknown): object {
    return { body }
  }

  @Get('/cookie/one')
  @Args([$p.cookie('a')])
  cookie(a: string | undefined): object {
    return { a: a ?? null }
  }

  @Get('/cookie/all')
  @Args([$p.cookie()])
  cookies(all: Record<string, string>): object {
    return { all }
  }

  @Get('/cookie/signed')
  @Args([$p.signedCookie('s')])
  signed(s: string | false | undefined): object {
    return { s: s ?? null }
  }

  @Get('/custom/url')
  @Args([$p.pick((req: { httpContext: IContext }) => req.httpContext.req.url)])
  custom(url: string): object {
    return { url }
  }
}
void Picks

const app = createWebApplication({ container: new CaffeineIoC() })

beforeAll(async () => {
  await app.bootstrap()
})

afterAll(async () => {
  await app.close()
})

describe('engine pickers', () => {
  it('picks params, query, a header, method, url, path and the context', async () => {
    const res = await app.fetch(new Request('http://localhost/picks/7?q=a', { headers: { 'x-h': 'v' } }))

    expect(await res.json()).toEqual({
      id: '7',
      q: 'a',
      h: 'v',
      method: 'GET',
      url: '/picks/7?q=a',
      path: '/picks/7',
      isContext: true,
    })
  })

  it('picks the request path decoded, without the query', async () => {
    const res = await app.fetch(new Request('http://localhost/picks/%61b?q=1'))

    expect(((await res.json()) as { path: string }).path).toBe('/picks/ab')
  })

  it('picks a repeated query key as a list', async () => {
    const res = await app.fetch(new Request('http://localhost/picks/7?q=a&q=b'))

    expect(((await res.json()) as { q: unknown }).q).toEqual(['a', 'b'])
  })

  it.each([
    ['x:8080', 8080],
    ['[::1]:9', 9],
    ['x', null],
  ])('picks the port the Host header %s names', async (host, port) => {
    const res = await app.fetch(new Request('http://localhost/picks/port/host', { headers: { host } }))

    expect(await res.json()).toEqual({ port })
  })

  it('picks 127.0.0.1 as the address of an in-process request', async () => {
    expect(await (await app.request('/picks/address/in')).json()).toEqual({ address: '127.0.0.1' })
  })

  it('picks a user of null before authentication', async () => {
    expect(await (await app.request('/picks/user/none')).json()).toEqual({ user: null })
  })

  it('hands a custom pick the context, reachable as req.httpContext too', async () => {
    expect(await (await app.request('/picks/custom/url')).json()).toEqual({ url: '/picks/custom/url' })
  })
})

describe('portOf', () => {
  it.each([
    ['example.com:3000', 3000],
    ['[::1]:8080', 8080],
    ['[::1]', null],
    ['example.com', null],
    ['example.com:', null],
  ])('reads %s as %s', (host, port) => {
    expect(portOf(host)).toBe(port)
  })
})

describe('the body pick', () => {
  it('hands the handler the parsed body, as ctx.req.body() reads it', async () => {
    const res = await app.request('/picks/body/json', {
      method: 'POST',
      body: JSON.stringify({ a: 1 }),
      headers: { 'content-type': 'application/json' },
    })

    expect(await res.json()).toEqual({ body: { a: 1 } })
  })
})

describe('the cookie picks', () => {
  const S = 's'.repeat(32)
  const signing = createWebApplication({ container: new CaffeineIoC() }).cookie(k => k.secret(S))

  beforeAll(async () => {
    await signing.bootstrap()
  })

  afterAll(async () => {
    await signing.close()
  })

  it('picks one cookie, and every cookie', async () => {
    const headers = { cookie: 'a=1' }

    expect(await (await app.fetch(new Request('http://localhost/picks/cookie/one', { headers }))).json()).toEqual({
      a: '1',
    })
    expect(await (await app.fetch(new Request('http://localhost/picks/cookie/all', { headers }))).json()).toEqual({
      all: { a: '1' },
    })
  })

  it('picks a signed cookie, verified', async () => {
    const value = await new HMACCookieSigner({ secret: S }).sign('v')

    const res = await signing.fetch(
      new Request('http://localhost/picks/cookie/signed', { headers: { cookie: `s=${value}` } }),
    )

    expect(await res.json()).toEqual({ s: 'v' })
  })
})

describe('engineCompilers', () => {
  // A pick names what it reads by its type: one no picker reads is refused when the route is compiled, not served.
  it('refuses a pick type no picker reads', () => {
    const compile = () => engineCompilers.args([{ type: 'nope' }] as never)

    expect(compile).toThrow(ErrConfiguration)
    expect(compile).toThrow(expect.objectContaining({ code: 'ERR_CONFIGURATION' }))
    expect(compile).toThrow('Cannot compile a parameter of type "nope": no picker reads it')
  })
})

// An argument read asynchronously can settle after the route timeout expired the request, while its 503 is still on
// its way: the handler must not start then, through either compiler.
describe('engine compilers after the route timeout', () => {
  function expiring(): { ctx: Context; pick: ReturnType<typeof $p.pick>; settle(): void } {
    const reason = new Error('The request was not answered in time')
    const ctx = { expired: false, signal: AbortSignal.abort(reason) } as unknown as Context
    let settle!: () => void
    const pick = $p.pick(
      () =>
        new Promise<string>(resolve => {
          settle = () => {
            ;(ctx as { expired: boolean }).expired = true
            resolve('late')
          }
        }),
      { async: true },
    )
    return { ctx, pick, settle: () => settle() }
  }

  it('starts no handler whose asynchronous argument settled after the request expired', async () => {
    const { ctx, pick, settle } = expiring()
    const fn = vi.fn()
    const handle = engineCompilers.handler([pick], fn)

    const result = handle(ctx, undefined)
    settle()
    await result

    expect(fn).toHaveBeenCalledTimes(0)
  })

  it('hands no arguments to a dispatch once an asynchronous one settled after the request expired', async () => {
    const { ctx, pick, settle } = expiring()
    const args = engineCompilers.args([pick])

    const result = args(ctx, undefined)
    settle()

    await expect(result).rejects.toBe(ctx.signal.reason)
  })
})

// A handler with one asynchronous argument is handed that argument alone once it settles.
describe('engineCompilers.handler with one asynchronous argument', () => {
  const ctx = { expired: false } as unknown as Context

  it('hands the handler the argument after its transform, and answers with what the handler returns', async () => {
    const fn = vi.fn((value: unknown) => (value as number) + 1)
    const handle = engineCompilers.handler(
      [
        $p.map(
          $p.pick(() => Promise.resolve(2), { async: true }),
          (v: number) => v * 10,
        ),
      ],
      fn,
    )

    expect(await handle(ctx, undefined)).toBe(21)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith(20)
  })

  it('rejects with the argument failure and starts no handler', async () => {
    const err = new Error('boom')
    const fn = vi.fn()
    const handle = engineCompilers.handler([$p.pick(() => Promise.reject(err), { async: true })], fn)

    await expect(handle(ctx, undefined)).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(0)
  })
})
