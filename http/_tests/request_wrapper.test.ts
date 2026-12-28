import { AsyncLocalStorage } from 'node:async_hooks'
import { connect as connectH2 } from 'node:http2'
import { connect } from 'node:net'

import { CaffeineIoC, Scopes } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, Router, type WebApplication } from '../index.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'
import { on } from '../platform/runtime.testkit.js'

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
  it('runs onRequestAborted outside the wrapper when the client leaves', async () => {
    const storageSeen = Promise.withResolvers<string | undefined>()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const built = createWebApplication({ adapter: adapter(), logger: false })
      .onRequest(() => next => storage.run('in', next))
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

    expect(seen).toBe(undefined)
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

// The runtime calls back from the connection, in the context of whatever it was doing: only the server can put the
// request's own back.
describe('wrap, over a socket', () => {
  const storage = new AsyncLocalStorage<string | undefined>()

  // Each request runs with its `x-n` header as its store. What its end hooks and the end of its
  // request scope find there is noted beside it. The last
  // request streams its answer whole before the others go on with theirs.
  function numbered(count: number, http2 = false) {
    const last = Promise.withResolvers<void>()
    const seen: Array<[string, string | undefined, string | undefined]> = []
    const ended = Promise.withResolvers<void>()
    const note = (where: string, n: string | undefined): void => {
      seen.push([where, n, storage.getStore()])
      if (seen.length === count * 3) {
        ended.resolve()
      }
    }
    class Session {
      n: string | undefined
    }
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(session => note('request scope', session.n)),
    )
    const built = createWebApplication({ adapter: adapter(), container, logger: false })
      .server(() => ({ http2 }))
      .wrap(ctx => {
        const n = ctx.req.header('x-n')
        return next => storage.run(n, next)
      })
      .onResponse(ctx => note('onResponse', ctx.req.header('x-n')))
      .onRequestEnd(ctx => note('onRequestEnd', ctx.req.header('x-n')))
      .mount(
        new Router('/stream')
          .get('/')
          .inject(i => ({ session: i.provide(Session) }))
          .handler(async function* (ctx, deps) {
            const n = ctx.req.header('x-n')
            deps.session.get().n = n
            yield 'a'
            if (n === String(count)) {
              last.resolve()
              return
            }
            await last.promise
            await new Promise(resolve => setImmediate(resolve))
            yield 'b'
          }),
      )
    app = built as unknown as App
    return { app, seen, ended: ended.promise }
  }

  it('covers onRequestAborted when the client leaves', async () => {
    const aborted = Promise.withResolvers<string | undefined>()
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    app = createWebApplication({ adapter: adapter(), logger: false })
      .wrap(() => next => storage.run('in', next))
      .onRequestAborted(() => aborted.resolve(storage.getStore()))
      .mount(
        new Router('/held').get('/').handler(async ctx => {
          started.resolve()
          await held.promise
          return ctx.signal.aborted
        }),
      ) as unknown as App
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    client.write('GET /held HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    client.destroy()
    const seen = await aborted.promise
    held.resolve()

    expect(seen).toBe('in')
  })

  // On Bun the runtime never hands over a request pipelined behind a streamed answer.
  it.runIf(on('node'))('keeps pipelined, streamed answers each in its own request to the end', async () => {
    const served = numbered(2)
    const { address } = await served.app.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    client.resume()
    client.write(
      'GET /stream HTTP/1.1\r\nHost: x\r\nx-n: 1\r\n\r\nGET /stream HTTP/1.1\r\nHost: x\r\nx-n: 2\r\nConnection: close\r\n\r\n',
    )
    await served.ended
    client.destroy()

    expect(served.seen.toSorted()).toEqual([
      ['onRequestEnd', '1', '1'],
      ['onRequestEnd', '2', '2'],
      ['onResponse', '1', '1'],
      ['onResponse', '2', '2'],
      ['request scope', '1', '1'],
      ['request scope', '2', '2'],
    ])
  })

  it.runIf(on('node'))('covers a streamed answer over HTTP/2 to the end', async () => {
    const served = numbered(1, true)
    const { address } = await served.app.run({ host: '127.0.0.1', port: 0 })

    const session = connectH2(`http://127.0.0.1:${address.port}`)
    session.request({ ':path': '/stream', 'x-n': '1' }).resume()
    await served.ended
    session.destroy()

    expect(served.seen).toEqual([
      ['onResponse', '1', '1'],
      ['onRequestEnd', '1', '1'],
      ['request scope', '1', '1'],
    ])
  })
})
