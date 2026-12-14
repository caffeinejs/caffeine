import { once } from 'node:events'
import { get, type IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'

import { MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished } from 'vitest'

import { createWebApplication } from '../../application.js'
import { createProxy, http2Transport, httpTransport, type ProxyTransport } from '../../core/proxy/index.js'
import { requestTo, startHTTP2Upstream, startUpstream } from '../../core/proxy/proxy.testkit.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'

/**
 * That the body a request was forwarded with is let go once it is sent, however long its answer stays open: an answer
 * such as a stream of events lasts for hours, and each would otherwise hold its request's body for as long.
 */

const ANSWERS = 20

/** The bodies sent, by the memory of each: a view kept elsewhere would keep the whole allocation. */
type Sent = WeakRef<ArrayBufferLike>[]

function newBody(sent: Sent): Uint8Array {
  const bytes = new Uint8Array(1 * MiB)
  sent.push(new WeakRef(bytes.buffer))
  return bytes
}

// Collects until one body at most is left, or the budget is. Each collection opens a turn of its own: `deref` keeps its
// target alive until the turn it is called in ends.
async function left(sent: Sent): Promise<number> {
  const deadline = performance.now() + 10 * Second
  for (;;) {
    await new Promise(resolve => setImmediate(resolve))
    globalThis.gc!()
    const held = sent.filter(ref => ref.deref() !== undefined).length
    if (held <= 1 || performance.now() >= deadline) {
      return held
    }
  }
}

/** Sends `ANSWERS` requests through `transport`, each with a body of its own, and reads the first bytes of each answer. */
async function openAnswers(transport: ProxyTransport, origin: string, sent: Sent): Promise<Readable[]> {
  const answers: Readable[] = []
  for (let i = 0; i < ANSWERS; i++) {
    const { body } = await transport.send(requestTo(`${origin}/`, { method: 'POST', body: newBody(sent) }))
    const answer = body as Readable
    answers.push(answer)
    await once(answer, 'readable')
  }
  return answers
}

describe('the body of a forwarded request', { timeout: 60_000 }, () => {
  it.each([
    ['httpTransport', startUpstream, httpTransport],
    ['http2Transport', startHTTP2Upstream, http2Transport],
  ] as const)('is let go by %s while its answer is open', async (_name, start, newTransport) => {
    const upstream = await start((req: Readable, res: { write(chunk: string): unknown }) => {
      req.resume()
      req.on('end', () => res.write('x'))
    })
    onTestFinished(() => upstream.close())
    const transport = newTransport()
    onTestFinished(() => transport.close?.())
    const sent: Sent = []

    const answers = await openAnswers(transport, upstream.origin, sent)

    // The last may still be on the stack.
    expect(await left(sent)).toBeLessThanOrEqual(1)
    expect(sent).toHaveLength(ANSWERS)
    expect(answers.filter(answer => answer.destroyed || answer.readableEnded)).toEqual([])
  })

  it('is let go by forward() while its answer is open', async () => {
    const proxy = createProxy({
      upstream: 'http://upstream.internal',
      // Keeps nothing of its request.
      transport: {
        send: async () => {
          const body = new Readable({ read: () => undefined })
          body.push('x')
          return { status: 200, headers: { 'content-type': 'text/event-stream' }, body }
        },
      },
    })
    const sent: Sent = []
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .mount(new Router('/').get('/events', () => proxy.forward({ method: 'POST', body: newBody(sent) })))
    onTestFinished(() => app.close())
    await app.run()

    const answers: IncomingMessage[] = []
    for (let i = 0; i < ANSWERS; i++) {
      const [answer] = (await once(get(`${app.address!.origin}/events`, { agent: false }), 'response')) as [
        IncomingMessage,
      ]
      onTestFinished(() => void answer.destroy())
      answer.on('error', () => undefined)
      answers.push(answer)
      await once(answer, 'readable')
    }

    expect(await left(sent)).toBeLessThanOrEqual(1)
    expect(sent).toHaveLength(ANSWERS)
    expect(answers.filter(answer => answer.destroyed || answer.readableEnded)).toEqual([])
  })
})
