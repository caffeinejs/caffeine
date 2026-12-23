import { Injectable } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch } from '../../decorators/index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { CookieSigner, type CookieUnsignResult } from '../cookie/signer.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrRouteConflict } from '../matcher/matcher.js'
import type { RouteOptions } from '../routing/options.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { ConstraintRequest, ConstraintStorage, ConstraintStrategy } from './constraints.js'
import { compileConstraints } from './derive.js'
import { kVersionHeader } from './keys.js'
import { constraint, version } from './route.js'

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

/** An exact-match store: a route registers under a string, a request names it. */
function exact(): ConstraintStorage {
  const stores = new Map<string, unknown>()
  return { get: value => stores.get(value) ?? null, set: (value, store) => void stores.set(value, store) }
}

/** An exact-match strategy reading `header`, which a route not naming it never matches once a request derives it. */
function strategy(name: string, header: string): ConstraintStrategy {
  return { name, mustMatchWhenDerived: true, storage: exact, deriveConstraint: req => req.header(header) }
}

const pets = () =>
  new Router('/pets')
    .config(version('1.0.0'))
    .get('/')
    .handler(() => 'v1')
const plain = () => new Router('/plain').get('/').handler(() => 'plain')

/** `/d`, answering the flavor its request names. */
function dish() {
  return new Router('/d')
    .get('/')
    .name('spicy')
    .config(constraint('flavor', 'spicy', { header: 'X-Flavor' }))
    .handler(() => 'spicy')
    .get('/')
    .name('mild')
    .config(constraint('flavor', 'mild', { header: 'X-Flavor' }))
    .handler(() => 'mild')
}

describe('route constraints on the engine', () => {
  // A request asking for a version reaches only a versioned route once the server versions any.
  it('answers 404 to a version asked of an unversioned route, once a route is versioned', async () => {
    const versioned = createWebApplication().mount(pets(), plain())
    app = versioned
    await versioned.bootstrap()

    expect((await versioned.request('/plain', { headers: { 'accept-version': '9.x' } })).status).toBe(404)
    await versioned.close()

    const unversioned = createWebApplication().mount(plain())
    app = unversioned
    await unversioned.bootstrap()

    expect((await unversioned.request('/plain', { headers: { 'accept-version': '9.x' } })).status).toBe(200)
  })

  // A cache keyed on the URL alone would serve one client the other's answer: a miss varies too.
  it('varies a miss on the declared header', async () => {
    const built = createWebApplication().mount(pets())
    app = built
    await built.bootstrap()

    const res = await built.request('/nope')

    expect(res.status).toBe(404)
    // The problem answer varies on Accept of its own.
    expect(res.headers.get('vary')).toBe('Accept, Accept-Version')
  })

  // A cache's hook reads `Vary` to decide what it may store: it must tell what the application said from what the server adds.
  it('hands onSend hooks the Vary the application wrote, and adds the declared header after them', async () => {
    const seen: (string | undefined)[] = []
    const spoken = new Router('/spoken').get('/').handler(ctx => {
      ctx.header('vary', 'Accept-Language')
      return 'hello'
    })
    const built = createWebApplication()
      .onSend(ctx => void seen.push(ctx.getHeader('vary')))
      .mount(pets(), spoken)
    app = built
    await built.bootstrap()

    const res = await built.request('/spoken')

    expect(seen).toEqual(['Accept-Language'])
    expect(res.headers.get('vary')).toBe('Accept-Language, Accept-Version')
  })

  it('keeps the declared header on an answer whose send hook removed Vary', async () => {
    const built = createWebApplication()
      .onSend(ctx => void ctx.removeHeader('vary'))
      .mount(pets(), plain())
    app = built
    await built.bootstrap()

    expect((await built.request('/plain')).headers.get('vary')).toBe('Accept-Version')
  })

  it('varies the plain 500 of a send hook that keeps failing', async () => {
    const built = createWebApplication()
      .onSend(() => {
        throw new Error('the hook is broken')
      })
      .mount(pets(), plain())
    app = built
    await built.bootstrap()

    const res = await built.request('/plain')

    expect(res.status).toBe(500)
    expect(res.headers.get('vary')?.split(', ').sort()).toEqual(['Accept', 'Accept-Version'])
  })

  it('varies the plain 500 of an error answer whose cookies cannot be signed', async () => {
    let signed = 0
    class Failing implements CookieSigner {
      sign(): Promise<string> {
        signed++
        return Promise.reject(new Error('no key'))
      }

      unsign(): Promise<CookieUnsignResult> {
        return Promise.resolve({ valid: false, renew: false, value: null })
      }
    }

    @Catch(Error)
    class SigningAgain implements ErrorHandler<Error> {
      handle(ctx: IContext) {
        ctx.cookie('again', '1', { signed: true })
        return 'caught'
      }
    }

    const built = createWebApplication()
      .cookie(k => k.signer(new Failing()))
      .mount(
        pets(),
        new Router('/signing')
          .catchBy([SigningAgain])
          .get('/')
          .handler(ctx => {
            ctx.cookie('s', 'v', { signed: true })
            return 'ok'
          }),
      )
    app = built
    await built.bootstrap()

    const res = await built.request('/signing')

    // The handler's cookie, then the error handler's.
    expect(signed).toBe(2)
    expect(res.status).toBe(500)
    expect(res.headers.get('vary')?.split(', ').sort()).toEqual(['Accept', 'Accept-Version'])
  })

  it('keeps the declared header on an answer an async send hook held, and on its failure', async () => {
    let failing = false
    const built = createWebApplication()
      .onSend(async ctx => {
        await Promise.resolve()
        ctx.removeHeader('vary')
        if (failing) {
          failing = false
          throw new Error('the hook failed once')
        }
      })
      .mount(pets(), plain())
    app = built
    await built.bootstrap()

    const held = await built.request('/plain')
    failing = true
    const failed = await built.request('/plain')

    expect([held.status, held.headers.get('vary')]).toEqual([200, 'Accept-Version'])
    expect([failed.status, failed.headers.get('vary')]).toEqual([500, 'Accept-Version'])
  })

  it('answers HEAD on a versioned GET only for its version', async () => {
    const built = createWebApplication().mount(pets())
    app = built
    await built.bootstrap()

    const head = await built.request('/pets', { method: 'HEAD', headers: { 'accept-version': '1.x' } })

    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect((await built.request('/pets', { method: 'HEAD' })).status).toBe(404)
  })

  it('selects a route by a strategy set on the server', async () => {
    const flavor = strategy('flavor', 'x-flavor')
    const built = createWebApplication()
      .server(() => ({ constraints: [flavor] }))
      .mount(dish())
    app = built
    await built.bootstrap()

    const spicy = await built.request('/d', { headers: { 'x-flavor': 'spicy' } })

    expect(await spicy.text()).toBe('spicy')
    expect(spicy.headers.get('vary')).toBe('X-Flavor')
    expect(await (await built.request('/d', { headers: { 'x-flavor': 'mild' } })).text()).toBe('mild')
  })

  it('selects a route by a strategy resolved out of the container', async () => {
    @Injectable()
    class Flavor implements ConstraintStrategy {
      readonly name = 'flavor'
      readonly mustMatchWhenDerived = true
      readonly header = 'x-flavor'

      storage(): ConstraintStorage {
        return exact()
      }

      deriveConstraint(req: ConstraintRequest): string | undefined {
        return req.header(this.header)
      }
    }

    const built = createWebApplication()
      .server(({ container }) => ({ constraints: [container.get(Flavor)] }))
      .mount(dish())
    app = built
    await built.bootstrap()

    expect(await (await built.request('/d', { headers: { 'x-flavor': 'mild' } })).text()).toBe('mild')
  })

  // A route that narrows a versioned router must stay versioned: dropping the version would serve every version.
  it('keeps its router’s version on a route that adds a constraint of its own', async () => {
    const built = createWebApplication()
      .server(() => ({ constraints: [strategy('flavor', 'X-Flavor')] }))
      .mount(
        new Router('/v')
          .config(version('1.0.0'))
          .get('/')
          .config(constraint('flavor', 'x', { header: 'X-Flavor' }))
          .handler(() => 'ok'),
      )
    app = built
    await built.bootstrap()

    expect((await built.request('/v', { headers: { 'x-flavor': 'x' } })).status).toBe(404)
    expect((await built.request('/v', { headers: { 'x-flavor': 'x', 'accept-version': '1.x' } })).status).toBe(200)
    expect((await built.request('/v', { headers: { 'x-flavor': 'y', 'accept-version': '1.x' } })).status).toBe(404)
  })

  // A null drops every constraint the route's groups set, where a Map would only add to them.
  it("drops a router's version on a route that declares constraints: null", async () => {
    const built = createWebApplication().mount(
      new Router('/v')
        .config(version('1.0.0'))
        .get('/')
        .config({ constraints: null })
        .handler(() => 'ok'),
    )
    app = built
    await built.bootstrap()

    expect((await built.request('/v')).status).toBe(200)
  })

  // What a route sets after its null is all it selects on, as an object or from a configurer: the null still drops what
  // its groups set.
  const toTestHost = (options: Partial<RouteOptions>): void => {
    options.constraints = constraint('host', 'test.example').constraints
  }
  it.each([
    ['an object', [constraint('host', 'test.example')]],
    ['a configurer', [toTestHost]],
    ['a configurer replacing an object', [constraint('host', 'other.example'), toTestHost]],
    [
      'two objects, the later replacing the host',
      [constraint('host', 'other.example'), constraint('host', 'test.example')],
    ],
  ])(
    "keeps a router's version dropped when a route adds a constraint after constraints: null, from %s",
    async (_, inputs) => {
      const built = createWebApplication().mount(
        new Router('/v')
          .config(version('1.0.0'))
          .get('/')
          .config({ constraints: null }, ...inputs)
          .handler(() => 'ok'),
      )
      app = built
      await built.bootstrap()

      expect([
        (await built.request('http://test.example/v')).status,
        (await built.request('http://other.example/v')).status,
      ]).toEqual([200, 404])
    },
  )

  it('refuses a constraint no strategy is named after', async () => {
    const built = createWebApplication().mount(
      new Router('/x')
        .get('/')
        .config(constraint('nope', 1))
        .handler(() => 'x'),
    )
    app = built

    const booting = built.bootstrap()

    await expect(booting).rejects.toThrow(ErrConfiguration)
    await expect(booting).rejects.toThrow('Cannot serve "GET /x": no constraint strategy is named "nope"')
  })

  it('refuses constraints written into the route options by hand', async () => {
    const built = createWebApplication().mount(
      new Router('/x')
        .get('/')
        .config({ constraints: { version: '1.0.0' } } as never)
        .handler(() => 'x'),
    )
    app = built

    await expect(built.bootstrap()).rejects.toThrow(
      'Cannot serve "GET /x": its constraints are not declared with constraint() or version()',
    )
  })

  // An empty declaration constrains nothing: the route is taken as an unconstrained one.
  it('takes an empty declaration for none', async () => {
    const empty = () =>
      new Router('/e')
        .get('/')
        .config({ constraints: new Map() })
        .handler(() => 'e')
    const built = createWebApplication().mount(empty(), empty())
    app = built

    await expect(built.bootstrap()).rejects.toThrow(
      'Cannot register "GET /e": a route with this method and path is already registered',
    )
  })

  it('refuses two routes of one path and version', async () => {
    const built = createWebApplication().mount(pets(), pets())
    app = built

    await expect(built.bootstrap()).rejects.toThrow(ErrRouteConflict)
  })

  // The fetch platform reads the host off the request's URL when no Host header names it.
  it('selects a route by the host the request names', async () => {
    const built = createWebApplication().mount(
      new Router('/h')
        .get('/')
        .config(constraint('host', 'api.example'))
        .handler(() => 'h'),
    )
    app = built
    await built.bootstrap()

    expect((await built.fetch(new Request('http://api.example/h'))).status).toBe(200)
    expect((await built.fetch(new Request('http://other.example/h'))).status).toBe(404)
  })

  it('lets a strategy replace the built-in version', async () => {
    const built = createWebApplication()
      .server(() => ({ constraints: [strategy('version', 'x-api')] }))
      .mount(
        new Router('/api')
          .get('/')
          .config(constraint('version', 'v7'))
          .handler(() => 'v7'),
      )
    app = built
    await built.bootstrap()

    expect((await built.request('/api', { headers: { 'x-api': 'v7' } })).status).toBe(200)
  })

  it('fails the request when a strategy throws', async () => {
    const boom: ConstraintStrategy = {
      name: 'boom',
      storage: exact,
      deriveConstraint: () => {
        throw new Error('boom')
      },
    }
    const built = createWebApplication()
      .server(() => ({ constraints: [boom] }))
      .mount(
        new Router('/b')
          .get('/')
          .config(constraint('boom', 'x'))
          .handler(() => 'b'),
      )
    app = built
    await built.bootstrap()

    expect((await built.request('/b')).status).toBe(500)
    expect((await built.request('/nope')).status).toBe(500)
  })

  it("reads a strategy's header from a Node request", async () => {
    const built = createWebApplication({ adapter: adapter() })
      .server(() => ({ constraints: [strategy('flavor', 'x-flavor')] }))
      .mount(dish())
    app = built
    await built.bootstrap()

    expect(await (await built.request('/d', { headers: { 'x-flavor': 'mild' } })).text()).toBe('mild')
  })

  it('varies on the header of a constrained route a plugin mounts', async () => {
    const built = createWebApplication()
      .server(() => ({ constraints: [strategy('flavor', 'x-flavor')] }))
      .use(context => {
        context.server.mount(
          new Router('/late')
            .config(constraint('flavor', 'spicy', { header: 'X-Flavor' }))
            .get('/')
            .handler(() => 'late'),
        )
      })
    app = built
    await built.bootstrap()

    const res = await built.request('/late', { headers: { 'x-flavor': 'spicy' } })

    expect(res.status).toBe(200)
    expect(res.headers.get('vary')).toBe('X-Flavor')
  })

  // Nothing is constrained, so no answer pays for a header.
  it('leaves Vary alone on a server with no constrained route', async () => {
    const built = createWebApplication().mount(plain())
    app = built
    await built.bootstrap()

    expect((await built.request('/plain')).headers.get('vary')).toBe(null)
  })
})

describe('compileConstraints', () => {
  it('derives nothing until a route registers a constraint', () => {
    const compiled = compileConstraints([])

    expect(compiled.derives).toBe(false)

    compiled.of({ options: version('1.0.0') }, ['GET'], '/x')

    expect(compiled.derives).toBe(true)
  })

  it('adds a header to Vary once a route that declares it registers', () => {
    const compiled = compileConstraints([])

    expect(compiled.vary).toBe(undefined)

    compiled.of({ options: version('1.0.0') }, ['GET'], '/x')
    const sent = new Map<string, string>()
    compiled.vary!({ getHeader: () => undefined, header: (name, value) => void sent.set(name, value) })

    expect(sent.get('vary')).toBe(kVersionHeader)
  })
})
