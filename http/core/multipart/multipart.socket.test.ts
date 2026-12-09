import { once } from 'node:events'
import { connect as http2Connect } from 'node:http2'
import { connect, type Socket } from 'node:net'

import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { on } from '../../platform/runtime.testkit.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { multipart, multipartBody } from './multipart.js'
import { encode, field } from './multipart.testkit.js'

/**
 * What a client sees on the socket: a file refused while it is still sending closes the connection, and a body read
 * to its end leaves it serving the next request.
 */

const B = 'socket-boundary'
const TYPE = `multipart/form-data; boundary=${B}`
const LISTEN = { host: '127.0.0.1', port: 0 }

let app: WebApplication<any, any, any, any> | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

function routes(): Router<any, any, any, any, any> {
  return new Router('/up')
    .post('/')
    .bodyLimit(64 * MiB)
    .handler(async ctx => {
      const form = await multipartBody(ctx).formData()
      return String(form.get('id') ?? 'file')
    })
}

async function start(http2 = false): Promise<string> {
  app = createWebApplication({ adapter: adapter() })
    .server(() => ({ http2, listen: LISTEN }))
    .shutdown(s => s.shutdownTimeout(1 * Second))
    .use(multipart(m => m.maxFileSize(1 * KiB)))
    .mount(routes())
  await app.run()
  return app.address!.origin
}

async function connected(origin: string): Promise<Socket> {
  const url = new URL(origin)
  const socket = connect(Number(url.port), url.hostname)
  await once(socket, 'connect')
  socket.setEncoding('utf8')
  socket.on('error', () => undefined)
  return socket
}

/** Everything the socket receives until `until` matches it. */
function receive(socket: Socket, until: RegExp): Promise<string> {
  return new Promise(resolve => {
    let text = ''
    const onData = (chunk: string) => {
      text += chunk
      if (until.test(text)) {
        socket.off('data', onData)
        resolve(text)
      }
    }
    socket.on('data', onData)
  })
}

const fileHead = `--${B}\r\nContent-Disposition: form-data; name="f"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`

describe('multipart() on the socket', () => {
  it(
    'answers 413 to a chunked file over maxFileSize while the client is still sending, and closes the connection',
    { fails: on('bun') },
    async () => {
      const socket = await connected(await start())
      const closed = once(socket, 'close')
      let answer = ''
      socket.on('data', (chunk: string) => (answer += chunk))

      const chunk = `${fileHead}${'x'.repeat(4 * KiB)}`
      socket.write(`POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: ${TYPE}\r\nTransfer-Encoding: chunked\r\n\r\n`)
      socket.write(`${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n`)
      await closed

      expect(answer.startsWith('HTTP/1.1 413')).toBe(true)
    },
  )

  it('serves two whole uploads on one keep-alive connection', async () => {
    const socket = await connected(await start())
    const request = (id: string) => {
      const body = Buffer.from(encode([field('id', id)], B))
      return Buffer.concat([
        Buffer.from(
          `POST /up HTTP/1.1\r\nHost: x\r\nContent-Type: ${TYPE}\r\nContent-Length: ${body.byteLength}\r\n\r\n`,
        ),
        body,
      ])
    }

    const first = receive(socket, /first$/)
    socket.write(request('first'))
    expect((await first).startsWith('HTTP/1.1 200')).toBe(true)

    const second = receive(socket, /second$/)
    socket.write(request('second'))
    expect((await second).startsWith('HTTP/1.1 200')).toBe(true)

    socket.destroy()
  })

  it('answers 413 over HTTP/2 to a file over maxFileSize, and closes its stream', async () => {
    const session = http2Connect(await start(true))
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/up', 'content-type': TYPE })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      const closed = once(stream, 'close')
      stream.resume()

      stream.write(`${fileHead}${'x'.repeat(4 * KiB)}`)

      expect(await status).toBe(413)
      await closed
    } finally {
      session.close()
    }
  })

  // A slow upload whose handler timed out: the form must not keep buffering what the client still sends. How the
  // adapter reads on and resets the stream is http-node's to test; here, what the handler's formData() is told.
  it(
    'fails formData() with ERR_REQUEST_BODY_DISCARDED once a timeout has answered an HTTP/2 upload still arriving',
    { fails: on('bun') },
    async () => {
      const started = Promise.withResolvers<void>()
      const failed = Promise.withResolvers<unknown>()
      app = createWebApplication({ adapter: adapter() })
        .server(() => ({ http2: true, listen: LISTEN, handlerTimeout: 1 * Second }))
        .shutdown(s => s.shutdownTimeout(1 * Second))
        .use(multipart())
        .mount(
          new Router('/slow')
            .post('/')
            .bodyLimit(64 * MiB)
            .onRequest(() => started.resolve())
            .handler(async ctx => {
              try {
                return [...(await multipartBody(ctx).formData()).keys()]
              } catch (err) {
                failed.resolve(err)
                throw err
              }
            }),
        )
      await app.run()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const session = http2Connect(app.address!.origin)
      session.on('error', () => undefined)
      try {
        const stream = session.request({ ':method': 'POST', ':path': '/slow', 'content-type': TYPE })
        stream.on('error', () => undefined)
        const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
        stream.resume()
        stream.write(`${fileHead}${'x'.repeat(64 * KiB)}`)
        await started.promise
        await vi.advanceTimersByTimeAsync(1 * Second)

        expect(await status).toBe(503)
        expect(((await failed.promise) as { code?: unknown }).code).toBe('ERR_REQUEST_BODY_DISCARDED')
      } finally {
        session.destroy()
        vi.useRealTimers()
      }
    },
  )
})
