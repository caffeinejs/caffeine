import { Readable } from 'node:stream'

import { FetchyHeaders, FetchyRequest } from '@caffeinejs/fetchy'
import { Pool } from 'undici'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { startTestServer, type TestServer } from './_tests/test_server.js'
import { UndiciTransport } from './undici_transport.js'

// These run against a local server, which answers with the bytes it read.
describe('UndiciTransport on a body read as it is sent', () => {
  let server: TestServer
  let pool: Pool

  beforeEach(async () => {
    server = await startTestServer()
    pool = new Pool(server.baseURL)
  })

  afterEach(async () => {
    await pool.destroy()
    await server.stop()
  })

  async function send(body: unknown) {
    const request = new FetchyRequest(
      'POST',
      server.baseURL,
      '/upload',
      new FetchyHeaders({ 'x-test-echo': 'raw' }),
      body as FetchyRequest['body'],
    )
    const response = await new UndiciTransport(pool).send(request)

    return { bytes: new Uint8Array(await response.arrayBuffer()) }
  }

  it('sends a Node stream whole', async () => {
    const { bytes } = await send(Readable.from(['part one, ', 'part two']))

    expect(new TextDecoder().decode(bytes)).toBe('part one, part two')
  })

  // A body made as it is read, such as a generated export, is an async iterable rather than a stream.
  it('sends an async iterable whole', async () => {
    async function* chunks() {
      yield 'part one, '
      yield 'part two'
    }

    const { bytes } = await send(chunks())

    expect(new TextDecoder().decode(bytes)).toBe('part one, part two')
  })
})
