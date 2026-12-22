import { KiB } from '@caffeinejs/std/bytes'
import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { type HTTPPlugin, type HTTPSetupContext } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { IRoute, IRouteGroup, RouteGroup } from '../routing/route.js'
import { HookBatch } from './batch.js'
import { callOnRoute, groupOf, openDefinition } from './route_definition.js'

declare module '../routing/options.js' {
  interface RouteOptions {
    testOpened?: boolean
    testWritten?: string
  }
}

const route = { name: 'list', bodyLimit: 1 * KiB, options: { testOpened: true } } as unknown as IRoute
const group: RouteGroup = { name: 'Pets', path: '/pets' }
const kit = {} as HTTPSetupContext

describe('openDefinition', () => {
  it('hands the route its options and records the hooks added while open', () => {
    const open = openDefinition(route, group, ['GET'], '/pets')
    const hook = (): void => undefined

    open.definition.onSend(hook).onSend(hook)

    expect(open.definition.options.testOpened).toBe(true)
    expect(open.added.onSend).toEqual([hook, hook])
  })

  // A placed hook is kept apart from the default ones, so the server can run it at its place among the others.
  it('records a hook given a position apart from the default ones', () => {
    const open = openDefinition(route, group, ['GET'], '/pets')
    const first = (): void => undefined
    const last = (): void => undefined

    open.definition.onSend(first, { position: 'first' }).onBeforeHandler(last, { position: 'last' })

    expect(open.placed.first.onSend).toEqual([first])
    expect(open.placed.last.onBeforeHandler).toEqual([last])
    expect(open.added.onSend).toBe(undefined)
    expect(open.added.onBeforeHandler).toBe(undefined)
  })

  it("records an onBeforeValidation hook given position 'last' apart from the default ones", () => {
    const open = openDefinition(route, group, ['POST'], '/pets')
    const last = (): void => undefined

    open.definition.onBeforeValidation(last, { position: 'last' })

    expect(open.placed.last.onBeforeValidation).toEqual([last])
    expect(open.added.onBeforeValidation).toBe(undefined)
  })

  it("records an onAfterHandler hook given position 'last' apart from the default ones", () => {
    const open = openDefinition(route, group, ['POST'], '/pets')
    const last = (): void => undefined

    open.definition.onAfterHandler(last, { position: 'last' })

    expect(open.placed.last.onAfterHandler).toEqual([last])
    expect(open.added.onAfterHandler).toBe(undefined)
  })

  // Ahead of every other hook, a request-side hook would run before the gates and guards that refuse the request.
  it("refuses position 'first' outside onSend", () => {
    const open = openDefinition(route, group, ['POST'], '/pets')

    expect(() => open.definition.onBeforeHandler(() => undefined, { position: 'first' })).toThrow(
      `Cannot add an onBeforeHandler hook to "POST /pets" at position 'first': only onSend takes it`,
    )
  })

  // Every request hook but `onBeforeValidation`, `onAfterHandler`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile.
  it('adds each hook at the point its method names', () => {
    const open = openDefinition(route, group, ['GET'], '/pets')
    const hooks = {
      onRequest: () => undefined,
      onBeforeValidation: () => undefined,
      onBeforeHandler: () => undefined,
      onAfterHandler: () => undefined,
      onSend: () => undefined,
      onResponse: () => undefined,
      onError: () => undefined,
      onRequestAborted: () => undefined,
      onRequestEnd: () => undefined,
    }

    open.definition
      .onRequest(hooks.onRequest)
      .onBeforeValidation(hooks.onBeforeValidation)
      .onBeforeHandler(hooks.onBeforeHandler)
      .onAfterHandler(hooks.onAfterHandler)
      .onSend(hooks.onSend)
      .onResponse(hooks.onResponse)
      .onError(hooks.onError)
      .onRequestAborted(hooks.onRequestAborted)
      .onRequestEnd(hooks.onRequestEnd)

    expect(open.added).toEqual({
      onRequest: [hooks.onRequest],
      onBeforeValidation: [hooks.onBeforeValidation],
      onBeforeHandler: [hooks.onBeforeHandler],
      onAfterHandler: [hooks.onAfterHandler],
      onSend: [hooks.onSend],
      onResponse: [hooks.onResponse],
      onError: [hooks.onError],
      onRequestAborted: [hooks.onRequestAborted],
      onRequestEnd: [hooks.onRequestEnd],
    })
  })

  // A hook added after the route was installed would never run: refused so the plugin finds out.
  it('refuses a hook once onRoute has returned', () => {
    const open = openDefinition(route, group, ['GET', 'POST'], '/pets')
    open.close()

    expect(() => open.definition.onRequest(() => undefined)).toThrow(ErrConfiguration)
    expect(() => open.definition.onRequest(() => undefined)).toThrow(
      'Cannot add a hook to "GET|POST /pets": onRoute has returned',
    )
    expect(() => open.definition.onRequest(() => undefined)).toThrow(
      'Call route.onRequest(...) inside the onRoute hook',
    )
  })

  // What a hook writes is this route's on this server: the compiled route, which every server shares, keeps its own.
  it('hands each definition a copy of the route options to write', () => {
    const open = openDefinition(route, group, ['GET'], '/pets')

    open.definition.options.testWritten = 'here'

    expect(open.definition.options).toEqual({ testOpened: true, testWritten: 'here' })
    expect(route.options).toEqual({ testOpened: true })
  })

  // Read on every request: a write after start-up would change a route's setting under requests in flight.
  it('freezes the options once onRoute has returned', () => {
    const open = openDefinition(route, group, ['GET'], '/pets')
    open.close()

    expect(() => {
      open.definition.options.testWritten = 'late'
    }).toThrow(TypeError)
  })

  it('gives what the route declares directly on the definition', () => {
    const { definition } = openDefinition(route, group, ['GET'], '/pets')

    expect(definition.name).toBe('list')
    expect(definition.bodyLimit).toBe(1 * KiB)
    expect(definition.group).toBe(group)
    expect(definition.methods).toEqual(['GET'])
    expect(definition.url).toBe('/pets')
  })
})

describe('groupOf', () => {
  it("gives a group's name, path, target, detail and listener, and nothing of the engine's", () => {
    class Pets {}
    const detail = {}
    const compiled = {
      name: 'Pets',
      path: '/pets',
      prefix: '/v1',
      target: Pets,
      detail,
      boundTo: 'admin',
      routes: [],
      onRequest: () => undefined,
    } as unknown as IRouteGroup

    expect(groupOf(compiled)).toEqual({ name: 'Pets', path: '/pets', target: Pets, detail, boundTo: 'admin' })
  })
})

describe('callOnRoute', () => {
  it('calls each batch in order with its own context', () => {
    const seen: string[] = []
    const first = new HookBatch({ name: 'first' } as unknown as HTTPSetupContext)
    const second = new HookBatch({ name: 'second' } as unknown as HTTPSetupContext)
    first.add('onRoute', (_route, k) => void seen.push((k as unknown as { name: string }).name))
    second.add('onRoute', (_route, k) => void seen.push((k as unknown as { name: string }).name))

    callOnRoute([first, second], openDefinition(route, group, ['GET'], '/pets').definition)

    expect(seen).toEqual(['first', 'second'])
  })

  // Nothing waits on onRoute: a promise would let a route serve before the hook finished with it.
  it('refuses an onRoute that returns a promise', () => {
    const batch = new HookBatch(kit)
    batch.add('onRoute', (async () => undefined) as unknown as () => void)

    expect(() => callOnRoute([batch], openDefinition(route, group, ['GET'], '/pets').definition)).toThrow(
      'Cannot run the onRoute hook for "GET /pets": it returned a promise',
    )
  })
})

describe('route options written in onRoute', () => {
  const writing: HTTPPlugin = ({ server }) => {
    server.onRoute(route => {
      route.options.testWritten = 'written'
    })
  }

  function reading(seen: unknown[]): HTTPPlugin {
    return ({ server }) => {
      server.onRoute(route => void seen.push(route.options.testWritten))
    }
  }

  // How a plugin keeps a setting per route without a map of its own: the request reads it back.
  it('reaches the request through ctx.options', async () => {
    const app = createWebApplication()
      .use(writing)
      .mount(new Router('/w').get('/', ctx => ({ written: ctx.options.testWritten ?? null })))

    try {
      await app.bootstrap()

      expect(await (await app.request('/w')).json()).toEqual({ written: 'written' })
    } finally {
      await app.close()
    }
  })

  it("leaves the group's error handling alone when an onRoute hook writes over it", async () => {
    const app = createWebApplication()
      .use(({ server }) => {
        server.onRoute(route => {
          ;(route.group as { handleError?: unknown }).handleError = () => 'hijacked'
        })
      })
      .mount(
        new Router('/w').get('/', () => {
          throw new Error('boom')
        }),
      )

    try {
      await app.bootstrap()

      expect((await app.request('/w')).status).toBe(500)
    } finally {
      await app.close()
    }
  })

  it("is seen by a later plugin's onRoute", async () => {
    const seen: unknown[] = []
    const app = createWebApplication()
      .use(writing)
      .use(reading(seen))
      .mount(new Router('/w').get('/', () => 'ok'))

    try {
      await app.bootstrap()

      expect(seen).toEqual(['written'])
    } finally {
      await app.close()
    }
  })
})
