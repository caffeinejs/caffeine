import { AsyncLocalStorage } from 'node:async_hooks'
import { connect } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, Router, type HookFn, type WebApplication } from '../index.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'

type App = WebApplication<never, never, unknown, NodeAdapter>
let app: App | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

// What a wrapper sets must also reach what the runtime calls back from the connection.
describe('an onRequest hook that wraps a request over a socket', () => {
  const storage = new AsyncLocalStorage<string>()

  function wrapped(routes: Router<any, any, any, any, any>) {
    const seen: Record<string, string | undefined> = {}
    const note = (where: string): void => {
      seen[where] = storage.getStore()
    }
    const wrapping = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<void>()
    const built = createWebApplication({ adapter: adapter(), logger: false })
      .onRequest(() => {
        wrapping.resolve()
        return next => storage.run('in', next)
      })
      .onResponse(() => note('onResponse'))
      .onRequestEnd(() => {
        note('onRequestEnd')
        ended.resolve()
      })
      .mount(routes)
    app = built as App
    return { app: app, seen, note, wrapping: wrapping.promise, ended: ended.promise }
  }

  it('keeps a request whose body arrives late inside its wrapper', async () => {
    const routes = new Router('/late')
    const served = wrapped(routes)
    routes.post('/').handler(ctx => {
      served.note('handler')
      return ctx.req.body()
    })
    const { address } = await served.app.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    let answer = ''
    client.setEncoding('utf8').on('data', (chunk: string) => {
      answer += chunk
    })
    const closed = new Promise<void>((resolve, reject) => {
      client.once('close', () => resolve()).once('error', reject)
    })
    client.write(
      'POST /late HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n{"a"',
    )
    await served.wrapping
    client.write(':1}')
    await closed
    await served.ended

    expect(answer.slice(answer.indexOf('\r\n\r\n') + 4)).toContain('{"a":1}')
    expect(served.seen).toEqual({ handler: 'in', onResponse: 'in', onRequestEnd: 'in' })
  })

  it('keeps every chunk of a streamed answer inside its wrapper', async () => {
    const routes = new Router('/stream')
    const served = wrapped(routes)
    routes.get('/').handler(async function* () {
      served.note('first chunk')
      yield 'a'
      await new Promise(resolve => setImmediate(resolve))
      served.note('second chunk')
      yield 'b'
    })
    const { address } = await served.app.run({ host: '127.0.0.1', port: 0 })

    const res = await fetch(`http://127.0.0.1:${address.port}/stream`)
    const text = await res.text()
    await served.ended

    expect(text).toBe('ab')
    expect(served.seen).toEqual({
      'first chunk': 'in',
      'second chunk': 'in',
      onResponse: 'in',
      onRequestEnd: 'in',
    })
  })
  it.each<[string, HookFn<'onRequest'>]>([
    ['at once', () => next => storage.run('in', next)],
    [
      'once it has waited',
      async () => {
        await new Promise(resolve => setImmediate(resolve))
        return next => storage.run('in', next)
      },
    ],
  ])('runs onRequestAborted inside a wrapper returned %s, when the client leaves', async (_when, hook) => {
    const storageSeen = Promise.withResolvers<string | undefined>()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const built = createWebApplication({ adapter: adapter(), logger: false })
      .onRequest(hook)
      .onRequestAborted(() => storageSeen.resolve(storage.getStore()))
      .mount(
        new Router('/held').get('/').handler(async ctx => {
          started.resolve()
          await held.promise
          return ctx.signal.aborted
        }),
      )
    app = built as App
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    client.write('GET /held HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    client.destroy()
    const seen = await storageSeen.promise
    held.resolve()

    expect(seen).toBe('in')
  })

  it('answers a body that goes over its limit late inside the wrapper', async () => {
    const routes = new Router('/late')
    const served = wrapped(routes)
    routes
      .post('/')
      .bodyLimit(4)
      .handler(ctx => ctx.req.body())
    served.app.onError(() => served.note('onError'))
    const { address } = await served.app.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    let answer = ''
    client.setEncoding('utf8').on('data', (chunk: string) => {
      answer += chunk
    })
    const closed = new Promise<void>((resolve, reject) => {
      client.once('close', () => resolve()).once('error', reject)
    })
    client.write(
      'POST /late HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n',
    )
    await served.wrapping
    client.write('5\r\n"a":1\r\n')
    await closed
    await served.ended

    expect(answer.startsWith('HTTP/1.1 413 ')).toBe(true)
    expect(served.seen).toEqual({ onError: 'in', onResponse: 'in', onRequestEnd: 'in' })
  })
})
