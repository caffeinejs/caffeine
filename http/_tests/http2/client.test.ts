import { once } from 'node:events'
import { constants, createServer, type Http2Server, type ServerHttp2Session } from 'node:http2'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it, onTestFinished } from 'vitest'

import { closeAll, exchange, open, type Exchange } from './client.js'
import type { Served } from './serve.js'

afterEach(() => {
  closeAll()
})

async function resetting(): Promise<Served> {
  const server: Http2Server = createServer()
  const sessions = new Set<ServerHttp2Session>()
  server.on('session', session => sessions.add(session))
  server.on('stream', stream => stream.close(constants.NGHTTP2_CANCEL))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(
    () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        for (const session of sessions) {
          session.destroy()
        }
      }),
  )

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    transport: 'h2c',
    connectOptions: {},
    close: () => Promise.resolve(),
  }
}

describe('the exchange helper writing a body', () => {
  it('stops writing and releases the body iterator when the peer resets the stream between two chunks', async () => {
    const served = await resetting()
    const session = open(served)
    let finished = false
    let released!: () => void
    const iteratorDone = new Promise<void>(resolve => {
      released = resolve
    })
    let call: Promise<Exchange> | undefined

    async function* body(): AsyncGenerator<Uint8Array> {
      try {
        yield Buffer.from('first')
        // The call settles when the stream closes, so the next chunk is asked for after the close event has fired.
        await call
        yield Buffer.from('second')
        finished = true
      } finally {
        released()
      }
    }

    call = exchange(session, { ':method': 'POST', ':path': '/' }, body())
    const result = await call
    await iteratorDone

    expect(result.end).toEqual({ kind: 'reset', code: constants.NGHTTP2_CANCEL })
    expect(finished).toBe(false)
  })
})
