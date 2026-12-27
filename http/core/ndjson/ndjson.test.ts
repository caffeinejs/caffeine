import { Readable } from 'node:stream'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { $t } from '@caffeinejs/application/schema'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { NDJSON } from '../../index.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { failing, lost, uncaughtDuring } from '../server/failing_stream.testkit.js'

async function* rows() {
  yield { n: 1 }
  yield { n: 2 }
}

const headClosed = Promise.withResolvers<void>()
const leftStarted = Promise.withResolvers<void>()
const leftHeld = Promise.withResolvers<void>()
const leftClosed = Promise.withResolvers<void>()

const routes = new Router('/n')
routes.get('/returned').handler(() => NDJSON(rows()))
routes.get('/string-first').handler(() =>
  NDJSON(
    (async function* () {
      yield 'a'
      yield { n: 1 }
    })(),
  ),
)
routes
  .get('/declared-text')
  .produces('text/csv')
  .handler(() => NDJSON(rows()))
routes
  .get('/schema')
  .schema({ response: { 200: $t.Object({ n: $t.Number() }) } })
  .handler(() =>
    NDJSON(
      (async function* () {
        yield { n: 1, secret: 's' }
      })(),
    ),
  )
routes.get('/sync').handler(() =>
  NDJSON(
    (function* () {
      yield { n: 1 }
    })(),
  ),
)
routes.get('/node-stream').handler(() => NDJSON(Readable.from([{ n: 1 }, { n: 2 }])))
routes.get('/web-stream').handler(() =>
  NDJSON(
    new ReadableStream({
      start(controller) {
        controller.enqueue({ n: 1 })
        controller.enqueue('a')
        controller.close()
      },
    }),
  ),
)
routes.get('/head-stream').handler(() => {
  // One row, then open until destroyed: only a release closes it.
  const stream = new Readable({ objectMode: true, read: () => undefined })
  stream.push({ n: 1 })
  stream.on('close', () => headClosed.resolve())
  return NDJSON(stream)
})
// Returned only after the client left: nothing ever reads the stream, so only a release closes it.
routes.get('/client-left').handler(async () => {
  leftStarted.resolve()
  await leftHeld.promise
  const stream = new Readable({ objectMode: true, read: () => undefined })
  stream.on('close', () => leftClosed.resolve())
  return NDJSON(stream)
})
const app = createWebApplication().mount(routes)

beforeAll(async () => {
  await app.bootstrap()
})

afterAll(async () => {
  await app.close()
})

async function get(path: string, init?: RequestInit): Promise<Response> {
  return app.fetch(new Request(`http://localhost/n${path}`, init))
}

describe('NDJSON', () => {
  it('sends the rows a handler returns as JSON lines under application/x-ndjson', async () => {
    const res = await get('/returned')

    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n')
  })

  it('writes a string row as a line of JSON, so a first string does not make the body text', async () => {
    const res = await get('/string-first')

    expect(await res.text()).toBe('"a"\n{"n":1}\n')
  })

  it('sends JSON lines over a type the route declared', async () => {
    const res = await get('/declared-text')

    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n')
  })

  it("writes each row with the route's response schema", async () => {
    const res = await get('/schema')

    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('sends the rows of a sync generator', async () => {
    const res = await get('/sync')

    expect(await res.text()).toBe('{"n":1}\n')
  })

  it('reads an object-mode Node stream as rows', async () => {
    const res = await get('/node-stream')

    expect(await res.text()).toBe('{"n":1}\n{"n":2}\n')
  })

  it('reads a web stream as rows', async () => {
    const res = await get('/web-stream')

    expect(await res.text()).toBe('{"n":1}\n"a"\n')
  })

  it('closes a stream a HEAD answer leaves unread', async () => {
    const res = await get('/head-stream', { method: 'HEAD' })

    expect(res.status).toBe(200)
    await headClosed.promise
  })

  it('closes a stream returned after the client left', async () => {
    const client = new AbortController()

    const answered = get('/client-left', { signal: client.signal })
    await leftStarted.promise
    client.abort()
    leftHeld.resolve()

    await leftClosed.promise
    await answered.catch(() => undefined)
  })
})

it('answers 500 through onError for rows of a Node stream that failed before their async handler returned them', async () => {
  const failure = new Error('the cursor is gone')
  const source = failing(failure)
  const seen: Error[] = []
  const served = createWebApplication()
    .onError((_ctx, err) => void seen.push(err))
    .mount(
      new Router('/f').get('/').handler(async () => {
        const rows = NDJSON(source)
        source.destroy()
        await lost(source)
        return rows
      }),
    )
  await served.bootstrap()

  try {
    let status: number | undefined
    const uncaught = await uncaughtDuring(async () => {
      status = (await served.fetch(new Request('http://localhost/f'))).status
    })

    expect(uncaught).toEqual([])
    expect(status).toBe(500)
    expect(seen.length).toBe(1)
    expect(seen[0]).toBe(failure)
  } finally {
    await served.close()
  }
})

// Returned after the client left, so nothing reads a row: the stream is let go as it is.
it('logs the failure of a web stream nothing read whose cancel fails', async () => {
  const failure = new Error('the cursor would not close')
  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const logged = Promise.withResolvers<void>()
  let failures = 0
  const error = (fields: unknown): void => {
    if ((fields as { err?: unknown }).err === failure) {
      failures++
      logged.resolve()
    }
  }
  const served = createWebApplication()
    .logger(b => b.use({ ...newNoopLogger(), error }))
    .mount(
      new Router('/f').get('/').handler(async () => {
        started.resolve()
        await held.promise
        return NDJSON(
          new ReadableStream({
            cancel() {
              throw failure
            },
          }),
        )
      }),
    )
  await served.bootstrap()

  try {
    const client = new AbortController()
    const answered = Promise.resolve(served.fetch(new Request('http://localhost/f', { signal: client.signal })))
    await started.promise
    client.abort()
    held.resolve()
    await logged.promise
    await answered.catch(() => undefined)

    expect(failures).toBe(1)
  } finally {
    await served.close()
  }
})
