import { Agent, request, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

import { KiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'

/** A request is let go once it is over, while its connection stays open. */

// Under the 1 MiB default body limit: the handler must run.
const BODY = Buffer.from(JSON.stringify({ data: 'x'.repeat(256 * KiB) }))

const apps: WebApplication[] = []
const agents: Agent[] = []

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    agent.destroy()
  }
  await Promise.all(apps.splice(0).map(app => app.close()))
})

// Collects until `ref` is gone, or the budget is. Each collection opens a turn of its own: `deref` keeps its target alive
// until the turn it is called in ends.
async function collected(ref: WeakRef<object>): Promise<boolean> {
  const deadline = performance.now() + 10 * Second
  do {
    await new Promise(resolve => setImmediate(resolve))
    globalThis.gc!()
    if (ref.deref() === undefined) {
      return true
    }
  } while (performance.now() < deadline)
  return false
}

/** Serves `routes` with `adapter()` on a free port: its origin. */
async function serve(routes: Router<any, any, any, any, any>): Promise<string> {
  const app = createWebApplication({ adapter: adapter() })
    .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    .mount(routes)
  apps.push(app)
  await app.run()
  return app.address!.origin
}

/** A client that keeps one connection open between requests and after them. */
function keptAlive(): Agent {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  agents.push(agent)
  return agent
}

/** Posts `BODY` to `path` and reads the answer to its end: its status, and the socket it went over. */
function post(agent: Agent, origin: string, path: string, type: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined
    const req = request(
      new URL(path, origin),
      { method: 'POST', agent, headers: { 'content-type': type, 'content-length': String(BODY.byteLength) } },
      res => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode!, socket: socket! }))
        res.on('error', reject)
      },
    )
    req.on('socket', s => (socket = s))
    req.on('error', reject)
    req.end(BODY)
  })
}

describe('a request served by adapter()', { timeout: 60_000 }, () => {
  it('lets a parsed body go once its answer has left, while its connection stays open', async () => {
    const refs: WeakRef<object>[] = []
    const routes = new Router('/x')
    routes.post('/json').handler(ctx => {
      refs.push(new WeakRef(ctx.req.body() as object))
      return 'ok'
    })
    const origin = await serve(routes)

    const { status, socket } = await post(keptAlive(), origin, '/x/json', 'application/json')

    expect(status).toBe(200)
    expect(refs).toHaveLength(1)
    expect(await collected(refs[0]!)).toBe(true)
    expect(socket.destroyed).toBe(false)
  })

  // The response lives on: whatever the platform keeps for it must not hold the body's bytes.
  it('lets the bytes of a buffer route go while its response lives', async () => {
    const refs: WeakRef<object>[] = []
    const responses: unknown[] = []
    const routes = new Router('/x')
    routes
      .post('/bytes')
      .body('buffer')
      .handler(ctx => {
        if (ctx.platform.name === 'node') {
          responses.push(ctx.platform.outgoing)
        }
        // The memory itself, not a view: a view kept elsewhere would keep the whole allocation.
        refs.push(new WeakRef((ctx.req.body() as Uint8Array).buffer))
        return 'ok'
      })
    const origin = await serve(routes)

    const { status } = await post(keptAlive(), origin, '/x/bytes', 'application/octet-stream')

    expect(status).toBe(200)
    expect(refs).toHaveLength(1)
    expect(await collected(refs[0]!)).toBe(true)
    expect((responses[0] as ServerResponse).writableFinished).toBe(true)
  })

  // A slow client can take minutes to read the answer.
  it('lets the bytes an onSend hook replaced with a stream go while that stream is still sent', async () => {
    const refs: WeakRef<object>[] = []
    const rest = Promise.withResolvers<void>()
    const routes = new Router('/x')
    routes
      .post('/replaced')
      .onSend((_ctx, payload) => {
        refs.push(new WeakRef((payload as Uint8Array).buffer))
        return new ReadableStream<Uint8Array>({
          start: controller => controller.enqueue(new Uint8Array([1])),
          async pull(controller) {
            await rest.promise
            controller.close()
          },
        })
      })
      .handler(() => new Uint8Array(256 * KiB))
    const origin = await serve(routes)

    const res = await fetch(new URL('/x/replaced', origin), { method: 'POST' })
    const reader = res.body!.getReader()
    const first = await reader.read()
    const gone = await collected(refs[0]!)
    rest.resolve()
    const last = await reader.read()

    expect(first).toEqual({ done: false, value: new Uint8Array([1]) })
    expect(gone).toBe(true)
    expect(last.done).toBe(true)
  })

  it('lets a request go once the waitUntil task it registered has settled', async () => {
    const refs: WeakRef<object>[] = []
    const held = Promise.withResolvers<void>()
    let task: Promise<void> | undefined
    const routes = new Router('/x')
    routes.post('/json').handler(ctx => {
      task = (async () => {
        await held.promise
      })()
      ctx.server.waitUntil!(task)
      refs.push(new WeakRef(ctx.req.body() as object))
      return 'ok'
    })
    const origin = await serve(routes)

    const { status } = await post(keptAlive(), origin, '/x/json', 'application/json')
    held.resolve()
    await task

    expect(status).toBe(200)
    expect(refs).toHaveLength(1)
    expect(await collected(refs[0]!)).toBe(true)
  })
})
