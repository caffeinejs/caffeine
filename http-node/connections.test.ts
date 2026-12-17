import { once } from 'node:events'
import { connect as http2Connect, type ClientHttp2Session } from 'node:http2'
import { connect as netConnect, createServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

import { type Feature, kFeatureConfigure, kFeatureName, kFeatureStop } from '@caffeinejs/application'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { type AnyRouter, createWebApplication, Router, type WebApplication } from '@caffeinejs/http'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { testTLS } from '@caffeinejs/testing/tls'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { trackConnections } from './connections.js'
import { node, type NodeAdapter } from './node.js'

const { key, cert } = testTLS()

type App = WebApplication<never, never, unknown, NodeAdapter>

let open: App | undefined

afterEach(async () => {
  // A close a failed test left waiting on a fake timer is let go first; then the clock is restored before anything
  // closes, since a fake clock never fires the close's own timers.
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync()
  }
  vi.useRealTimers()
  await open?.close().catch(() => undefined)
  open = undefined
})

/** A route answering at once, and one whose handler holds until the test releases it. */
function routes() {
  const inFlight = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const router = new Router('/drain')
  router.get('/fast').handler(() => ({ ok: true }))
  router.get('/slow').handler(async () => {
    inFlight.resolve()
    await release.promise
    return { ok: true }
  })
  return { router, inFlight, release }
}

async function start(router: AnyRouter, settings: object = {}, budget = 5 * Second) {
  const app = createWebApplication({ adapter: node() })
    .logger(b => b.use(newNoopLogger()))
    .server(() => settings as never)
    .shutdown(s => s.drainDelay(0).shutdownTimeout(budget))
    .mount(router)
  open = app
  const { address } = await app.run({ host: '127.0.0.1', port: 0 })
  return { app, port: address.port, origin: address.origin }
}

/** Reads what arrives on `socket` until `done` says it is all there. */
function reading(socket: Socket | TLSSocket, done: (received: string) => boolean): Promise<string> {
  socket.setEncoding('utf8')
  return new Promise(resolve => {
    let received = ''
    socket.on('data', (chunk: string) => {
      received += chunk
      if (done(received)) {
        resolve(received)
      }
    })
    socket.on('close', () => resolve(received))
  })
}

function h2(path: string, session: ClientHttp2Session): Promise<number> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':path': path })
    let status = 0
    stream.on('response', headers => (status = Number(headers[':status'])))
    stream.on('data', () => undefined)
    stream.on('end', () => resolve(status))
    stream.on('error', reject)
    stream.end()
  })
}

describe('trackConnections', () => {
  // Kept past its close, every connection a server ever had would stay in memory for as long as the server runs.
  it('lets go of a connection once it closes, and of no other', async () => {
    const server = createServer()
    const tracked = trackConnections(server)
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const clients: Socket[] = []
    const connect = async (): Promise<Socket> => {
      const accepted = once(server, 'connection') as Promise<[Socket]>
      clients.push(netConnect((server.address() as AddressInfo).port, '127.0.0.1'))
      return (await accepted)[0]
    }
    try {
      const gone = await connect()
      const kept = await connect()
      expect(tracked.size).toBe(2)

      const closed = once(gone, 'close')
      gone.destroy()
      await closed

      expect(tracked.size).toBe(1)
      expect(tracked.has(kept)).toBe(true)
    } finally {
      clients.forEach(client => client.destroy())
      server.close()
    }
  })
})

describe('closing the Node application', () => {
  it('lets a request in flight finish, then waits for the client to close the connection it kept alive', async () => {
    const { router, inFlight, release } = routes()
    const { app, port } = await start(router)

    const idle = netConnect(port, '127.0.0.1')
    idle.on('error', () => undefined)
    const answered = reading(idle, received => received.endsWith('{"ok":true}'))
    idle.write('GET /drain/fast HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
    await answered

    const slow = netConnect(port, '127.0.0.1')
    slow.on('error', () => undefined)
    try {
      const answer = reading(slow, received => received.endsWith('{"ok":true}'))
      slow.write('GET /drain/slow HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
      await inFlight.promise
      // Idle as the close starts: ended by it.
      idle.once('close', release.resolve)
      let settled = false
      const closed = app.close().finally(() => (settled = true))

      expect(await answer).toMatch(/^HTTP\/1\.1 200 .*\r\nConnection: keep-alive\r\n/s)
      await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
      expect(settled).toBe(false)

      slow.end()
      await expect(closed).resolves.toBeUndefined()
    } finally {
      slow.destroy()
    }
  })

  // Node keeps the connection open past its answer: waiting for that would leave the features none of the budget.
  it('stops the features once the answer is sent, with its connection still open', async () => {
    const stopping = Promise.withResolvers<void>()
    let stopped = false
    const work: Feature = {
      [kFeatureName]: 'work',
      [kFeatureConfigure]() {},
      [kFeatureStop]() {
        stopped = true
        stopping.resolve()
      },
    }
    const { router, inFlight, release } = routes()
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(newNoopLogger()))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .install(work)
      .mount(router)
      .listener('admin', l => l.server(() => ({ listen: { host: '127.0.0.1', port: 0 } })))
    open = app
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    const server = app.instance as NetServer

    const kept = netConnect(address.port, '127.0.0.1')
    kept.on('error', () => undefined)
    try {
      const answer = reading(kept, received => received.endsWith('{"ok":true}'))
      kept.write('GET /drain/slow HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
      await inFlight.promise
      let settled = false
      const closed = app.close().finally(() => (settled = true))
      while (server.listening) {
        await new Promise(resolve => setImmediate(resolve))
      }
      await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
      expect(stopped).toBe(false)

      release.resolve()
      expect(await answer).toMatch(/^HTTP\/1\.1 200 .*\r\nConnection: keep-alive\r\n/s)
      await stopping.promise
      expect(settled).toBe(false)

      kept.end()
      await expect(closed).resolves.toBeUndefined()
    } finally {
      release.resolve()
      kept.destroy()
    }
  })

  it('cuts a request in flight as the budget ends, never before, and close() resolves', async () => {
    const { router, inFlight, release } = routes()
    const { app, port } = await start(router, {}, 20 * Second)
    const server = app.instance as NetServer
    const accepted = new Promise<Socket>(resolve => server.once('connection', resolve))

    const busy = netConnect(port, '127.0.0.1')
    busy.on('error', () => undefined)
    try {
      busy.write('GET /drain/slow HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
      const socket = await accepted
      await inFlight.promise

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let settled = false
      const closed = app.close().finally(() => (settled = true))
      // The drain delay of 0 is a timer too; the budget starts as the server stops listening.
      while (server.listening) {
        await vi.advanceTimersByTimeAsync(0)
        await new Promise(resolve => setImmediate(resolve))
      }

      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      await new Promise(resolve => setImmediate(() => setImmediate(resolve)))
      expect(settled).toBe(false)
      expect(socket.destroyed).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(socket.destroyed).toBe(true)
      await expect(closed).resolves.toBeUndefined()
    } finally {
      release.resolve()
      busy.destroy()
    }
  })

  // The connection is kept alive past an answer in flight as the close starts: only the budget, or the client, ends it.
  it('cuts a connection still open at the budget when an onClose hook failed before it, and logs the hook', async () => {
    const failure = new Error('Cannot close the pool')
    const logged = Promise.withResolvers<unknown>()
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => logged.resolve((fields as { err: unknown }).err),
    }
    const { router, inFlight, release } = routes()
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(logger))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .mount(router)
      .onClose(() => {
        throw failure
      })
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    const server = app.instance as NetServer
    const accepted = new Promise<Socket>(resolve => server.once('connection', resolve))
    const kept = netConnect(address.port, '127.0.0.1')
    kept.on('error', () => undefined)
    try {
      kept.write('GET /drain/slow HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
      const socket = await accepted
      await inFlight.promise

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const closed = app.close()
      // The drain delay of 0 is a timer too; the budget starts as the server stops listening.
      while (server.listening) {
        await vi.advanceTimersByTimeAsync(0)
        await new Promise(resolve => setImmediate(resolve))
      }
      release.resolve()
      expect(await logged.promise).toBe(failure)
      expect(socket.destroyed).toBe(false)

      await vi.advanceTimersByTimeAsync(20 * Second)
      await expect(closed).resolves.toBeUndefined()
      expect(socket.destroyed).toBe(true)
    } finally {
      release.resolve()
      kept.destroy()
    }
  })

  // Node's HTTP layer meets a TLS connection once its handshake ends, so none of its own closes reaches this one.
  it('cuts a connection that never began its TLS handshake once the budget is spent', async () => {
    const { app, port } = await start(routes().router, { https: { key, cert } }, 20 * Second)
    const server = app.instance as NetServer
    const accepted = new Promise<Socket>(resolve => server.once('connection', resolve))
    const silent = netConnect(port, '127.0.0.1')
    silent.on('error', () => undefined)
    try {
      const socket = await accepted

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const closed = app.close()
      // The drain delay of 0 is a timer too; the budget starts as the server stops listening.
      while (server.listening) {
        await vi.advanceTimersByTimeAsync(0)
        await new Promise(resolve => setImmediate(resolve))
      }

      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      expect(socket.destroyed).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(socket.destroyed).toBe(true)
      await expect(closed).resolves.toBeUndefined()
    } finally {
      silent.destroy()
    }
  })

  // Servers close one after another: the budget runs out on the first, and a client comes to the next one before its
  // turn. Nothing cuts a connection accepted past the forced close, so the listener must have stopped accepting by then.
  it('refuses a connection to a listener not yet closed once the budget is spent, and close() resolves', async () => {
    const { router, inFlight, release } = routes()
    let late: Socket | undefined
    const outcome = Promise.withResolvers<string>()
    const app = createWebApplication({ adapter: node() })
      .logger(b => b.use(newNoopLogger()))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
      .mount(router)
      .listener('admin', l => l.server(() => ({ listen: { host: '127.0.0.1', port: 0 } })))
      .onClose(async () => {
        const listener = app.listeners.get('admin')!
        ;(listener.instance as NetServer).once('connection', () => outcome.resolve('accepted'))
        late = netConnect(port, '127.0.0.1')
        late.once('error', () => outcome.resolve('refused'))
        await outcome.promise
      })
    const { address } = await app.run({ host: '127.0.0.1', port: 0 })
    const port = app.listeners.get('admin')!.address!.port

    const request = fetch(`http://127.0.0.1:${address.port}/drain/slow`).catch(() => undefined)
    await inFlight.promise
    const closed = app.close()
    try {
      await expect(closed).resolves.toBeUndefined()
      expect(await outcome.promise).toBe('refused')
    } finally {
      late?.destroy()
      release.resolve()
      await request
    }
  })

  it('lets an HTTP/1.1 request in flight finish on an allowHTTP1 server, then closes the connection it kept alive', async () => {
    const { router, inFlight, release } = routes()
    const { app, port } = await start(router, { https: { key, cert }, http2: { allowHTTP1: true } })

    const keptAlive = (path: string) => {
      const socket = tlsConnect({
        host: '127.0.0.1',
        port,
        ca: cert,
        servername: 'localhost',
        ALPNProtocols: ['http/1.1'],
      })
      socket.on('error', () => undefined)
      const answered = reading(socket, received => received.endsWith('{"ok":true}'))
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`)
      return { socket, answered }
    }

    const idle = keptAlive('/drain/fast')
    expect(await idle.answered).toMatch(/^HTTP\/1\.1 200 /)
    const slow = keptAlive('/drain/slow')
    await inFlight.promise

    const closed = app.close()
    while ((app.instance as NetServer).listening) {
      await new Promise(resolve => setImmediate(resolve))
    }
    release.resolve()

    expect(await slow.answered).toMatch(/^HTTP\/1\.1 200 [\s\S]*\r\n\r\n\{"ok":true\}$/)
    idle.socket.end()
    slow.socket.end()
    await expect(closed).resolves.toBeUndefined()
  })

  // A budget past the test's timeout: a close that waits for the budget fails the test.
  it('closes without waiting out the budget with an idle HTTP/2 session still open', async () => {
    const { app, origin } = await start(routes().router, { https: { key, cert }, http2: true }, 60 * Second)
    const session = http2Connect(origin, { ca: cert, servername: 'localhost' })
    session.on('error', () => undefined)
    expect(await h2('/drain/fast', session)).toBe(200)

    // The client never closes it: the server does.
    const ended = new Promise<void>(resolve => session.once('close', resolve))
    try {
      await expect(app.close()).resolves.toBeUndefined()
      await ended
    } finally {
      session.destroy()
    }
  })

  it('lets an HTTP/2 stream in flight finish while the server closes', async () => {
    const { router, inFlight, release } = routes()
    const { app, origin } = await start(router, { https: { key, cert }, http2: true })
    const session = http2Connect(origin, { ca: cert, servername: 'localhost' })
    session.on('error', () => undefined)

    const request = h2('/drain/slow', session)
    await inFlight.promise
    const goaway = new Promise(resolve => session.once('goaway', resolve))

    const closed = app.close()
    await goaway
    release.resolve()

    expect(await request).toBe(200)
    await expect(closed).resolves.toBeUndefined()
    session.close()
  })
})
