import { Router, SSE, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { brewer } from '../index.js'

/** A route that answers with `SSE()`, read through `$events`. */

// Made anew for each test, and read by the route when it is called.
let hold: { readonly next: PromiseWithResolvers<void>; readonly left: PromiseWithResolvers<void> }
beforeEach(() => {
  hold = { next: Promise.withResolvers(), left: Promise.withResolvers() }
})
afterEach(() => hold.next.resolve())

const streams = new Router('/streams')
  .get('/orders')
  .handler(() =>
    SSE(async function* () {
      yield { event: 'order', id: '1', data: { n: 1 } }
      yield { comment: 'nothing to read' }
      yield { data: 'two\nlines' }
    }),
  )
  .get('/held')
  .handler(() => {
    const { next, left } = hold
    return SSE(async function* (signal) {
      signal.addEventListener('abort', () => left.resolve(), { once: true })
      yield { event: 'first', data: 1 }
      await next.promise
      yield { event: 'second', data: 2 }
    })
  })

// A client that stops part-way can leave a connection holding a partial request, which a graceful close would wait
// out (caffeinejs/caffeine#131): the close cuts it after a second.
const app = createWebApplication({ adapter: node() })
  .shutdown(s => s.shutdownTimeout(1 * Second))
  .mount(streams)

let origin: string

beforeAll(async () => {
  await app.run()
  origin = app.address!.origin
})

afterAll(async () => {
  await app.close()
})

describe.each([
  ['in process', () => brewer(app)],
  ['over a socket', () => brewer<typeof app>(origin)],
] as const)('brewer reading server-sent events, %s', (_transport, connect) => {
  it('should give each event the route sends, and none for a comment', async () => {
    const client = connect()
    const res = await client.streams.orders.get()

    const events = await Array.fromAsync(client.$events(res))

    expect(events.map(({ event, data, id }) => ({ event, data, id }))).toEqual([
      { event: 'order', data: '{"n":1}', id: '1' },
      { event: undefined, data: 'two\nlines', id: undefined },
    ])
    expect(events[0]!.json()).toEqual({ n: 1 })
  })

  it('should give each event as it arrives, before the next one exists', async () => {
    const client = connect()
    const events = client.$events(await client.streams.held.get())

    expect((await events.next()).value?.event).toBe('first')
    hold.next.resolve()
    expect((await events.next()).value?.event).toBe('second')
    expect((await events.next()).done).toBe(true)
  })

  it("should stop the route's source when the loop is left", async () => {
    const client = connect()
    const res = await client.streams.held.get()

    for await (const event of client.$events(res)) {
      expect(event.event).toBe('first')
      break
    }

    await hold.left.promise
  })
})

describe('brewer reading server-sent events over a socket', () => {
  it("should reject the next read and stop the route's source when the call aborts", async () => {
    const client = brewer<typeof app>(origin)
    const controller = new AbortController()
    const events = client.$events(await client.streams.held.get({ signal: controller.signal }))

    expect((await events.next()).value?.event).toBe('first')
    controller.abort()

    await expect(events.next()).rejects.toHaveProperty('name', 'AbortError')
    await hold.left.promise
  })
})
