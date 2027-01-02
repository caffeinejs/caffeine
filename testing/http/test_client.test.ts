import { ErrApplicationClosed } from '@caffeinejs/application'
import { $t } from '@caffeinejs/application/schema'
import { ErrBrewTooManyFollowUps, type Authenticator, type Interceptor } from '@caffeinejs/brewer'
import { $i, CaffeineIoC, Scopes, type OnDestroy } from '@caffeinejs/di'
import { Controller, Get, Router, Guards, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Guard, type GuardReturn } from '@caffeinejs/http/guards'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { newTestContainer } from '../test_container.js'
import { ErrTestClientAlreadyReady, ErrTestClientTarget, testClient } from './index.js'

const petSchema = $t.Object({ id: $t.Integer(), name: $t.String() })

class Greeter {
  // Private, so a proxy standing in for the instance would break on it. It must not be proxied.
  readonly #greeting = 'hello'

  greet(name: string): string {
    return `${this.#greeting} ${name}`
  }
}

class Repository {
  all(): string[] {
    return ['real']
  }
}

/** A router with no dependencies, covering the shapes a request can take. */
function newPets() {
  return new Router('/pets')
    .get('/', () => [{ id: 1, name: 'Rex' }])
    .post('/')
    .schema({ body: petSchema })
    .status(201)
    .handler(ctx => ctx.body({ created: ctx.req.body() }))
    .get('/search')
    .handler(ctx => ({ tags: ctx.req.queries('tag') ?? [], tenant: ctx.req.header('x-tenant') }))
    .get('/missing')
    .handler(ctx => ctx.status(404).body({ detail: 'gone' }))
    .get('/:id')
    .schema({ params: $t.Object({ id: $t.Integer() }), response: { 200: petSchema } })
    .handler(ctx => ({ id: ctx.req.param().id, name: 'Rex' }))
}

/** A route behind a bearer token: it answers 401 to anything but `Bearer fresh`, and records what each request carried. */
function newVault(seen: Array<string | null>) {
  return new Router('/vault').get('/').handler(ctx => {
    const authorization = ctx.req.header('authorization') ?? null
    seen.push(authorization)
    if (authorization !== 'Bearer fresh') {
      ctx.status(401).header('www-authenticate', 'Bearer error="invalid_token"')
      return { open: false }
    }
    return { open: true }
  })
}

describe('testClient()', () => {
  describe('given routers rather than an application', () => {
    it('should answer without the test building or readying anything', async () => {
      await using client = testClient(newPets())

      expect(await (await client.pets.get()).json()).toEqual([{ id: 1, name: 'Rex' }])
    })

    it('should place each path parameter in its own segment', async () => {
      await using client = testClient(newPets())

      expect(await (await client.pets({ id: 7 }).get()).json()).toEqual({ id: 7, name: 'Rex' })
    })

    it('should repeat a query key per array item and send per-call headers', async () => {
      await using client = testClient(newPets())

      const res = await client.pets.search.get({ query: { tag: ['a', 'b'] }, headers: { 'x-tenant': 't1' } })

      expect(await res.json()).toEqual({ tags: ['a', 'b'], tenant: 't1' })
    })

    it('should send an object body as JSON and report the declared status', async () => {
      await using client = testClient(newPets())

      const res = await client.pets.post({ body: { id: 2, name: 'Milou' } })

      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({ created: { id: 2, name: 'Milou' } })
    })

    it('should resolve a failing status rather than throwing it', async () => {
      await using client = testClient(newPets())

      const res = await client.pets.missing.get()

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ detail: 'gone' })
    })

    it('should mount every router it was handed, prefixes included', async () => {
      const pets = new Router('/pets').get('/', () => ({ from: 'pets' }))
      const petsAdmin = new Router('/pets/admin').get('/', () => ({ from: 'admin' }))
      const orders = new Router('/orders').get('/', () => ({ from: 'orders' }))

      await using client = testClient([pets, petsAdmin, orders])

      expect(await (await client.pets.get()).json()).toEqual({ from: 'pets' })
      expect(await (await client.pets.admin.get()).json()).toEqual({ from: 'admin' })
      expect(await (await client.orders.get()).json()).toEqual({ from: 'orders' })
    })

    it('should route only the routers given, not a controller declared alongside', async () => {
      @Controller('/leaked')
      class LeakedController {
        @Get('/')
        index() {
          return { leaked: true }
        }
      }

      void LeakedController

      await using client = testClient(newPets())

      expect((await client.$fetch('/leaked')).status).toBe(404)
      expect((await client.$fetch('/pets')).status).toBe(200)
    })

    it('should reject an empty list of routers', () => {
      expect(() => testClient([])).toThrow(ErrTestClientTarget)
    })

    it('should reject a target that is neither an application nor a router', () => {
      expect(() => testClient({} as never)).toThrow(ErrTestClientTarget)
    })
  })

  describe('given an application', () => {
    it('should ready it, so a test does not have to', async () => {
      const app = createWebApplication({ adapter: node() }).mount(newPets())

      // Deliberately not readied: an un-readied application has registered no routes and answers 404.
      await using client = testClient(app)

      expect(await (await client.pets.get()).json()).toEqual([{ id: 1, name: 'Rex' }])
    })

    it('should expose the application and its container', async () => {
      const app = createWebApplication({ adapter: node() }).mount(newPets())
      await using client = testClient(app)

      expect(client.$app).toBe(app)
      expect(client.$container).toBe(app.container)
    })

    it('should leave it configurable until the first request readies it', async () => {
      const seen: string[] = []
      await using client = testClient(newPets())

      client.$app.onRequest(ctx => {
        seen.push(ctx.req.url)
      })

      await client.pets.get()

      expect(seen).toEqual(['/pets'])
    })
  })

  describe('given dependencies to replace', () => {
    function newGreet() {
      return new Router('/greet')
        .inject({ greeter: Greeter, missing: $i.optional(class Absent {}) })
        .get('/:name')
        .handler((ctx, deps) => ({ message: deps.greeter.greet(ctx.req.param('name')!) }))
    }

    it('should hand the handler what "inject" names, by the name it reads it under', async () => {
      await using client = testClient(newGreet(), {
        inject: { greeter: { greet: (name: string) => `MOCK ${name}` } },
      })

      expect(await (await client.greet({ name: 'ada' }).get()).json()).toEqual({ message: 'MOCK ada' })
    })

    it('should leave a dependency it did not replace resolving as it did', async () => {
      await using client = testClient(newGreet(), { bind: c => c.bind(Greeter, t => t.toSelf()) })

      // Greeter reads a private field, which would throw if the instance itself had been proxied.
      expect(await (await client.greet({ name: 'ada' }).get()).json()).toEqual({ message: 'hello ada' })
    })

    it('should replace the name in every router that declares it', async () => {
      const greet = newGreet()
      const hail = new Router('/hail')
        .inject({ greeter: Greeter })
        .get('/:name')
        .handler((ctx, deps) => ({ message: deps.greeter.greet(ctx.req.param('name')!) }))

      await using client = testClient([greet, hail], {
        inject: { greeter: { greet: (name: string) => `MOCK ${name}` } },
      })

      expect(await (await client.greet({ name: 'ada' }).get()).json()).toEqual({ message: 'MOCK ada' })
      expect(await (await client.hail({ name: 'ada' }).get()).json()).toEqual({ message: 'MOCK ada' })
    })

    it('should replace a dependency of an application that has not been readied', async () => {
      const app = createWebApplication({ adapter: node() }).mount(newGreet())

      await using client = testClient(app, {
        inject: { greeter: { greet: (name: string) => `MOCK ${name}` } },
      })

      expect(await (await client.greet({ name: 'ada' }).get()).json()).toEqual({ message: 'MOCK ada' })
    })

    it('should refuse to replace a dependency of an application that is already ready', async () => {
      const container = new CaffeineIoC({ decorators: false })
      container.bind(Greeter, t => t.toSelf())

      const app = createWebApplication({ adapter: node(), container }).mount(newGreet())
      await app.bootstrap()

      try {
        // The bags were built during setup, so a shim installed now would be read by nothing.
        expect(() => testClient(app, { inject: { greeter: {} as Greeter } })).toThrow(ErrTestClientAlreadyReady)
      } finally {
        await app.close()
      }
    })

    it('should take a container the test built', async () => {
      const source = new CaffeineIoC({ decorators: false })
      source.bind(Repository, t => t.toSelf())

      const router = new Router('/items')
        .inject({ repository: Repository })
        .get('/')
        .handler((_ctx, deps) => ({ items: deps.repository.all() }))

      await using client = testClient(router, {
        container: newTestContainer(source)
          .overrideWithMock(Repository, { all: () => ['mocked'] })
          .build(),
      })

      expect(await (await client.items.get()).json()).toEqual({ items: ['mocked'] })
    })

    it('should resolve a transient binding per access, as it would without a client', async () => {
      class Counter {
        static created = 0
        readonly id = ++Counter.created
      }

      const router = new Router('/count')
        .inject({ counter: Counter })
        .get('/')
        .handler((_ctx, deps) => ({ id: deps.counter.id }))

      await using client = testClient(router, {
        bind: c => c.bind(Counter, t => t.toSelf().lifetime(Scopes.TRANSIENT)),
        inject: { unused: 'ignored' } as never,
      })

      const first = (await (await client.count.get()).json()) as { id: number }
      const second = (await (await client.count.get()).json()) as { id: number }

      expect(second.id).toBe(first.id + 1)
    })

    it('should restore the container it was given when the client closes', async () => {
      const container = new CaffeineIoC({ decorators: false })
      container.bind(Greeter, t => t.toSelf())

      const before = Object.getOwnPropertyDescriptor(container, 'resolver')
      const client = testClient(newGreet(), { container, inject: { greeter: {} as Greeter } })

      await client.$ready()
      expect(Object.getOwnPropertyDescriptor(container, 'resolver')).not.toEqual(before)

      await client.$close()

      expect(Object.getOwnPropertyDescriptor(container, 'resolver')).toEqual(before)
    })

    it('should restore the container it was given even when the application fails to close', async () => {
      const container = new CaffeineIoC({ decorators: false })
      container.bind(Greeter, t => t.toSelf())
      const before = Object.getOwnPropertyDescriptor(container, 'resolver')
      const client = testClient(newGreet(), {
        container,
        inject: { greeter: {} as Greeter },
        configure: app =>
          void app.onClose(() => {
            throw new Error('cannot flush')
          }),
      })
      await client.$ready()

      await expect(client.$close()).rejects.toBeInstanceOf(AggregateError)

      expect(Object.getOwnPropertyDescriptor(container, 'resolver')).toEqual(before)
    })
  })

  describe('given a builder to configure', () => {
    it('should apply what "configure" set before the application was built', async () => {
      class DenyGuard implements Guard {
        guard(): GuardReturn {
          return false
        }
      }

      const router = new Router('/secret').get('/', () => ({ ok: true }))

      await using client = testClient(router, {
        configure: builder => {
          builder.container.bind(DenyGuard, t => t.toSelf())
          builder.install(Guards(guards => guards.global(DenyGuard)))
        },
      })

      // The guard is registered on the builder, so it reaches a route the router never mentions it on.
      expect((await client.secret.get()).status).toBe(403)
    })
  })

  describe('given request options for every call', () => {
    it('should send its headers on every request, and let a call override them', async () => {
      await using client = testClient(newPets(), { headers: { 'x-tenant': 'from-client' } })

      expect(await (await client.pets.search.get()).json()).toMatchObject({ tenant: 'from-client' })
      expect(await (await client.pets.search.get({ headers: { 'x-tenant': 'from-call' } })).json()).toMatchObject({
        tenant: 'from-call',
      })
    })

    // A token that changes between two assertions is read as each request is made, not when the client was.
    it('should read a headers function on every request, sending what it holds at the time', async () => {
      let tenant = 'acme'
      await using client = testClient(newPets(), { headers: () => ({ 'x-tenant': tenant }) })

      expect(await (await client.pets.search.get()).json()).toMatchObject({ tenant: 'acme' })
      tenant = 'globex'
      expect(await (await client.pets.search.get()).json()).toMatchObject({ tenant: 'globex' })
    })

    // The application is the transport: a fetch of its own would skip the readying, so none is ever used.
    it('should never send through a fetch of its own, even one a cast let through', async () => {
      const elsewhere = vi.fn(async () => new Response(null, { status: 418 }))
      await using client = testClient(newPets(), { fetch: elsewhere } as never)

      expect((await client.pets.get()).status).toBe(200)
      expect(elsewhere).not.toHaveBeenCalled()
    })
  })

  describe('given interceptors', () => {
    const stamp: Interceptor = async (request, next) => {
      request.headers.set('x-tenant', 'from-interceptor')
      return next(request)
    }

    // A test drives the same stack the application's own front end sends through.
    it('should run them around every typed call and $request', async () => {
      await using client = testClient(newPets(), { interceptors: [stamp] })

      expect(await (await client.pets.search.get()).json()).toMatchObject({ tenant: 'from-interceptor' })
      expect(await (await client.$request('GET', '/pets/search')).json()).toMatchObject({ tenant: 'from-interceptor' })
    })

    // The raw escape hatch sends exactly what the test wrote.
    it('should leave $fetch as it is', async () => {
      await using client = testClient(newPets(), { interceptors: [stamp] })

      expect(await (await client.$fetch('/pets/search')).json()).toEqual({ tags: [] })
    })

    // The readying happens in the transport, under the interceptors: what they hand on finds the application ready.
    it('should ready an application given unready before the first request they hand on', async () => {
      await using client = testClient(createWebApplication({ adapter: node() }).mount(newPets()), {
        interceptors: [stamp],
      })

      expect(await (await client.pets.search.get()).json()).toMatchObject({ tenant: 'from-interceptor' })
    })
  })

  describe('given an authenticator', () => {
    const refresh: Authenticator = (request, _response, attempt) => {
      request.headers.set('authorization', 'Bearer fresh')
      return attempt === 1 ? request : null
    }

    // A token refresh is tested in process: the application's 401 is answered, and the call resolves with what followed.
    it("should answer the application's 401 and resolve with the follow-up", async () => {
      const seen: Array<string | null> = []
      await using client = testClient(newVault(seen), {
        headers: { authorization: 'Bearer expired' },
        authenticator: refresh,
      })

      expect(await (await client.vault.get()).json()).toEqual({ open: true })
      expect(seen).toEqual(['Bearer expired', 'Bearer fresh'])
    })

    // The limit is the client's to set: one allowed a single follow-up stops at the second 401.
    it('should stop at the maxFollowUps it is given', async () => {
      const seen: Array<string | null> = []
      const neverRight: Authenticator = request => {
        request.headers.set('authorization', 'Bearer still-wrong')
        return request
      }
      await using client = testClient(newVault(seen), { authenticator: neverRight, maxFollowUps: 1 })

      await expect(client.vault.get()).rejects.toBeInstanceOf(ErrBrewTooManyFollowUps)
      expect(seen).toHaveLength(2)
    })

    // An application is driven with the same options as the routers it would mount.
    it('should answer for an application target too', async () => {
      const seen: Array<string | null> = []
      await using client = testClient(createWebApplication({ adapter: node() }).mount(newVault(seen)), {
        headers: { authorization: 'Bearer expired' },
        authenticator: refresh,
      })

      expect((await client.vault.get()).status).toBe(200)
      expect(seen).toEqual(['Bearer expired', 'Bearer fresh'])
    })
  })

  describe('given the escape hatches', () => {
    it('should reach a route by raw path', async () => {
      await using client = testClient(newPets())

      expect(await (await client.$fetch('/pets/7')).json()).toEqual({ id: 7, name: 'Rex' })

      const created = await client.$fetch('/pets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 3, name: 'Idefix' }),
      })

      expect(created.status).toBe(201)
    })

    it('should reach a route by method and path', async () => {
      await using client = testClient(newPets())

      const res = await client.$request('GET', '/pets/:id', { params: { id: 9 } })

      expect(await res.json()).toEqual({ id: 9, name: 'Rex' })
    })
  })

  describe('given a client that is done with', () => {
    it('should close the application it built', async () => {
      const client = testClient(newPets())
      await client.pets.get()

      const close = vi.spyOn(client.$app, 'close')
      await client.$close()

      expect(close).toHaveBeenCalledTimes(1)
    })

    it('should close an application it was given', async () => {
      const app = createWebApplication({ adapter: node() }).mount(newPets())
      const client = testClient(app)
      await client.pets.get()

      await client.$close()

      // A closed application refuses to serve; readying it again does not bring it back.
      await expect(app.request('/pets')).rejects.toThrow()
    })

    it('should close an application the test runs, even when no request went through the client', async () => {
      const app = createWebApplication({ adapter: node(), logger: false })
        .shutdown(s => s.drainDelay(0))
        .mount(newPets())
      onTestFinished(() => app.close())
      await app.run({ port: 0, host: '127.0.0.1' })
      const client = testClient(app)

      await client.$close()

      expect(app.address).toBe(undefined)
    })

    it('should close an application the test readied once the block that holds the client ends', async () => {
      const app = createWebApplication({ adapter: node() }).mount(newPets())
      onTestFinished(() => app.close())
      await app.bootstrap()

      {
        await using _client = testClient(app)
      }

      await expect(app.request('/pets')).rejects.toBeInstanceOf(ErrApplicationClosed)
    })

    it('should refuse a call sent right before it closes, rather than leave an application running for it', async () => {
      const client = testClient(newPets())
      const sent = expect(client.pets.get()).rejects.toBeInstanceOf(ErrApplicationClosed)

      await client.$close()

      await sent
    })

    it('should refuse a run() still under way when it closes, and leave nothing listening', async () => {
      const app = createWebApplication({ adapter: node(), logger: false }).mount(newPets())
      onTestFinished(() => app.close())
      const running = expect(app.run({ port: 0, host: '127.0.0.1' })).rejects.toBeInstanceOf(ErrApplicationClosed)

      await testClient(app).$close()

      await running
      expect(app.address).toBe(undefined)
    })

    it('should tear down what a bootstrap() of the test opened before it failed', async () => {
      let destroyed = 0
      class Pool implements OnDestroy {
        onDestroy(): void {
          destroyed++
        }
      }
      const container = new CaffeineIoC({ decorators: false })
      container.bind(Pool, t => t.toSelf())
      // Nothing binds the dependency, so the routes fail to compile once the container is up.
      const broken = new Router('/greet').inject({ greeter: Greeter }).get('/', () => ({}))
      const app = createWebApplication({ adapter: node(), logger: false, container }).mount(broken)
      onTestFinished(() => app.close())
      await expect(app.bootstrap()).rejects.toThrow()

      await testClient(app).$close()

      expect(destroyed).toBe(1)
    })

    it("should reject with the application's error when a hook throws while it closes", async () => {
      const boom = new Error('cannot flush')
      const app = createWebApplication({ adapter: node(), logger: false })
        .mount(newPets())
        .onClose(() => {
          throw boom
        })
      await app.bootstrap()

      await expect(testClient(app).$close()).rejects.toSatisfy(
        (failure: unknown) => failure instanceof AggregateError && failure.errors[0] === boom,
      )
    })

    it('should close once, however many times it is asked', async () => {
      const client = testClient(newPets())
      await client.pets.get()

      const close = vi.spyOn(client.$app, 'close')

      await client.$close()
      await client.$close()

      expect(close).toHaveBeenCalledTimes(1)
    })

    it('should close a client that never made a request', async () => {
      const client = testClient(newPets())

      await expect(client.$close()).resolves.toBeUndefined()
      // Closed for good, as the application's own close leaves it.
      await expect(client.$app.bootstrap()).rejects.toBeInstanceOf(ErrApplicationClosed)
    })
  })
})
