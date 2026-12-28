import { createServer } from 'node:net'

import {
  createApplication,
  ErrApplicationStarted,
  FeatureBuilder,
  kFeatureName,
  newConfiguration,
  type FeatureConfigureKit,
} from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { type AdapterSettings, type WebApplication, Router } from '../../index.js'
import { adapter, type NodeAdapter } from '../../platform/adapter.testkit.js'
import type { ActionResult } from '../../response.js'
import { ErrPipelineSealed } from '../error/common.js'
import { listenersOf, type ListenerBuilder, type ListenerConfigurer } from './listener.js'

/**
 * Listeners are a list the application keeps: the application adds to it with `.listener(...)`, a feature with
 * `listenersOf(kit).add(...)`. A name is taken once, whoever takes it, so what is mounted on or bound to it is never
 * served by the wrong server.
 */

const listener = { host: '127.0.0.1', port: 0 }

/** A feature shipping a listener of its own, the way a metrics feature ships its port. */
class Probe<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'probe'

  readonly #name: string
  readonly #listener: ListenerConfigurer<C, AdapterSettings<NodeAdapter>> | undefined

  constructor(name: string, listener?: ListenerConfigurer<C, AdapterSettings<NodeAdapter>>) {
    super()
    this.#name = name
    this.#listener = listener
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    listenersOf<C, AdapterSettings<NodeAdapter>>(kit).add(this.#name, this.#listener)
  }
}

/** A feature that keeps the kit it was configured with, as a careless one might. */
class Keeper extends FeatureBuilder {
  readonly [kFeatureName] = 'keeper'
  kit: FeatureConfigureKit | undefined

  protected override configure(kit: FeatureConfigureKit): void {
    this.kit = kit
  }
}

describe('listeners', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  it('serves a router mounted on a listener a feature added, on that listener alone', async () => {
    app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: listener }))
      .install(
        new Probe('probe', l =>
          l.server(() => ({ listen: listener })).mount(new Router('/probe').get('/', () => ({ up: true }))),
        ),
      ) as WebApplication

    await app.run()

    const probe = app.listeners.get('probe')!
    expect(await (await fetch(`${probe.address!.origin}/probe`)).json()).toEqual({ up: true })
    expect((await fetch(`${app.address!.origin}/probe`)).status).toBe(404)
  })

  it('serves a router mounted on both the application and a listener on each, since neither claims it', async () => {
    const jobs = new Router('/jobs').get('/', () => 'jobs')

    app = createWebApplication({ adapter: adapter() })
      .listener('probe', l => l.mount(jobs))
      .mount(jobs) as WebApplication
    await app.bootstrap()

    expect((await app.listeners.get('probe')!.request('/jobs')).status).toBe(200)
    expect((await app.request('/jobs')).status).toBe(200)
    expect(app.routeGroups.map(group => [group.name, group.boundTo])).toEqual([
      ['Jobs', undefined],
      ['Jobs', 'probe'],
    ])
  })

  it('hands the callback the resolved configuration, so a port read from it is the one listened on', async () => {
    // Below every OS's ephemeral range (Linux starts it at 32768, macOS and Windows at 49152): a port the OS assigns,
    // the application's own server on port 0 included, can never be the one the probe just freed.
    const listenable = (port: number) =>
      new Promise<boolean>(resolve => {
        const probe = createServer()
        probe.once('error', () => resolve(false))
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
      })
    let free = 20_000 + Math.floor(Math.random() * 10_000)
    while (!(await listenable(free))) {
      free++
    }
    const schema = $t.Object({ admin: $t.Object({ host: $t.String(), port: $t.Number() }) })
    const conf = newConfiguration(schema)
      .source(new InlineConfigSource({ admin: { host: '127.0.0.1', port: free } }))
      .build().config
    app = createWebApplication({ adapter: adapter(), config: conf })
      .server(() => ({ listen: listener }))
      .listener('admin', (l, { config }) => l.server(() => ({ listen: config.admin }))) as WebApplication

    await app.run()

    expect(app.listeners.get('admin')!.address!.port).toBe(free)
  })

  it('keeps the order listeners were added in, the application before the features it configures', async () => {
    app = createWebApplication({ adapter: adapter() })
      .install(new Probe('probe'))
      .listener('admin')
      .listener('metrics') as WebApplication

    await app.bootstrap()

    expect([...app.listeners.keys()]).toEqual(['admin', 'metrics', 'probe'])
  })

  it('refuses a name a feature takes after the application took it, when the application starts', async () => {
    app = createWebApplication({ adapter: adapter() }).listener('admin').install(new Probe('admin')) as WebApplication

    await expect(app.bootstrap()).rejects.toMatchObject({
      code: 'ERR_CONFIGURATION',
      message: expect.stringMatching(/^Cannot add listener "admin": a listener named "admin" is already added/),
    })
  })

  it('refuses a listener added once the application has started: nothing would build it', async () => {
    app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    expect(() => app!.listener('late')).toThrow(ErrApplicationStarted)
  })

  it('refuses a listener a feature adds through a kit it kept past start-up', async () => {
    const keeper = new Keeper()
    app = createWebApplication({ adapter: adapter() }).install(keeper) as WebApplication
    await app.bootstrap()

    expect(() => listenersOf(keeper.kit!).add('late')).toThrow(ErrApplicationStarted)
  })

  it('refuses a feature adding a listener to an application that runs no server', async () => {
    const headless = createApplication().install(new Probe('probe'))

    await expect(headless.bootstrap()).rejects.toMatchObject({
      code: 'ERR_CONFIGURATION',
      message: expect.stringMatching(/^Cannot add a listener: the application is not a web application/),
    })
    await headless.close().catch(() => undefined)
  })
})

describe('ListenerBuilder on… methods', () => {
  // What a server runs is composed when it is built: a plugin or a hook added to a builder kept past that would never
  // run, so it is refused.
  it('refuses a plugin and a hook added to a builder kept past its server being built', async () => {
    let kept: ListenerBuilder | undefined
    const app = createWebApplication({ adapter: adapter() }).listener('admin', l => {
      kept = l
    })

    try {
      await app.bootstrap()

      for (const late of [() => kept!.use(() => undefined), () => kept!.onRequest(() => undefined)]) {
        let thrown: unknown
        try {
          late()
        } catch (err) {
          thrown = err
        }
        expect(thrown).toBeInstanceOf(ErrPipelineSealed)
        expect((thrown as ErrPipelineSealed).code).toBe('ERR_PIPELINE_SEALED')
      }
    } finally {
      await app.close()
    }
  })

  // A listener's hooks are its own: the application's server never runs them.
  it('runs a listener hook on that listener alone', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l.onSend(ctx => void ctx.header('x-listener', 'admin')).mount(new Router('/jobs').get('/', () => 'jobs')),
      )
      .mount(new Router('/own').get('/', () => 'own'))

    try {
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/jobs')).headers.get('x-listener')).toBe('admin')
      expect((await app.request('/own')).headers.get('x-listener')).toBe(null)
    } finally {
      await app.close()
    }
  })

  // Every request hook but `onBeforeValidation`, `onBeforeSerialization`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile. Each hook pushes its method's name, and they are added in
  // reverse, so a wrong point changes the trace. The first request fails, the second is answered with an object, and the
  // third ends aborted: its caller cancels the body.
  it('runs each hook at the point its method names', async () => {
    const trace: string[] = []
    let ended = Promise.withResolvers<void>()
    let calls = 0
    const failing = new Router().get('/fail', (): ActionResult => {
      if (++calls === 1) {
        throw new Error('boom')
      }
      if (calls === 2) {
        return { a: 1 }
      }
      // Never ends: the caller cancels it.
      return new ReadableStream<Uint8Array>({ start: c => c.enqueue(new Uint8Array(1)) })
    })
    const app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
      l
        .onClose(() => void trace.push('onClose'))
        .onBeforeClose(() => void trace.push('onBeforeClose'))
        .onReady(() => void trace.push('onReady'))
        .onRoute(() => void trace.push('onRoute'))
        .onRequestEnd(() => {
          trace.push('onRequestEnd')
          ended.resolve()
        })
        .onRequestAborted(() => void trace.push('onRequestAborted'))
        .onResponse(() => void trace.push('onResponse'))
        .onSend(() => void trace.push('onSend'))
        .onError(() => void trace.push('onError'))
        .onBeforeSerialization(() => void trace.push('onBeforeSerialization'))
        .onBeforeHandler(() => void trace.push('onBeforeHandler'))
        .onBeforeValidation(() => void trace.push('onBeforeValidation'))
        .onRequest(() => void trace.push('onRequest'))
        .mount(failing),
    )

    try {
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/fail')).status).toBe(500)
      await ended.promise

      ended = Promise.withResolvers<void>()
      expect(await (await app.listeners.get('admin')!.request('/fail')).json()).toEqual({ a: 1 })
      await ended.promise

      ended = Promise.withResolvers<void>()
      await (await app.listeners.get('admin')!.request('/fail')).body!.cancel()
      await ended.promise
    } finally {
      await app.close()
    }

    expect(trace).toEqual([
      'onRoute',
      'onReady',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onError',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onBeforeSerialization',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onSend',
      'onRequestAborted',
      'onRequestEnd',
      'onBeforeClose',
      'onClose',
    ])
  })

  it("keeps a listener's body parsers to its own server", async () => {
    const echo = () => new Router('/e').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))
    const init = (type: string) => ({
      method: 'POST',
      body: new TextEncoder().encode('x'),
      headers: { 'content-type': type },
    })
    const app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .bodyParser('application/xml', () => 'xml')
          .removeBodyParser('text/plain')
          .mount(echo()),
      )
      .mount(echo())

    try {
      await app.bootstrap()
      const admin = app.listeners.get('admin')!

      const adminXML = await admin.request('/e', init('application/xml'))
      expect({ status: adminXML.status, body: await adminXML.json() }).toEqual({ status: 200, body: { body: 'xml' } })
      expect((await admin.request('/e', init('text/plain'))).status).toBe(415)

      expect((await app.request('/e', init('application/xml'))).status).toBe(415)
      const own = await app.request('/e', init('text/plain'))
      expect({ status: own.status, body: await own.json() }).toEqual({ status: 200, body: { body: 'x' } })
    } finally {
      await app.close()
    }
  })

  it("removes every body parser of a listener's own server, and hands one added with { body: 'stream' } the stream", async () => {
    const echo = () => new Router('/e').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))
    const init = (type: string) => ({
      method: 'POST',
      body: new TextEncoder().encode('x'),
      headers: { 'content-type': type },
    })
    const app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .removeAllBodyParsers()
          .bodyParser('application/x-s', (_ctx, body) => body instanceof ReadableStream, { body: 'stream' })
          .mount(echo()),
      )
      .mount(echo())

    try {
      await app.bootstrap()
      const admin = app.listeners.get('admin')!

      expect((await admin.request('/e', init('text/plain'))).status).toBe(415)
      const streamed = await admin.request('/e', init('application/x-s'))
      expect({ status: streamed.status, body: await streamed.json() }).toEqual({ status: 200, body: { body: true } })
      expect((await app.request('/e', init('text/plain'))).status).toBe(200)
    } finally {
      await app.close()
    }
  })
})
