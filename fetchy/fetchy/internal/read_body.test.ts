import { describe, expect, it } from 'vitest'

import type { FetchyResponse } from '../response.js'
import { readBytes, readText } from './read_body.js'

function chunked(...chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk)
        }

        controller.close()
      },
    }),
  )
}

describe('readBytes and readText', () => {
  it('reads a body of many chunks whole and in order', async () => {
    const response = chunked(Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6))

    await expect(readBytes(response)).resolves.toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6))
  })

  it('decodes a character split across chunks', async () => {
    const response = chunked(Uint8Array.of(0xe2, 0x82), Uint8Array.of(0xac))

    await expect(readText(response)).resolves.toBe('€')
  })

  it('drops a leading byte order mark, as text() does', async () => {
    const response = new Response(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61))

    await expect(readText(response)).resolves.toBe('a')
  })

  it('reads a response with no body as empty', async () => {
    const bytes = await readBytes(new Response(null))

    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(bytes.byteLength).toBe(0)
    await expect(readText(new Response(null))).resolves.toBe('')
  })

  it('refuses a body already read, as text() does', async () => {
    const response = new Response('x')
    await response.text()

    await expect(readText(response)).rejects.toBeInstanceOf(TypeError)
  })

  it("rejects with the stream's own error", async () => {
    const failure = new Error('cut')
    let pulls = 0
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          pulls++

          if (pulls === 1) {
            controller.enqueue(Uint8Array.of(1))
          } else {
            controller.error(failure)
          }
        },
      }),
    )

    await expect(readBytes(response)).rejects.toBe(failure)
  })

  it('reads a response that is not a native Response through its own methods', async () => {
    const response: FetchyResponse = {
      status: 200,
      statusText: 'OK',
      ok: true,
      headers: new Headers(),
      bodyUsed: false,
      body: new ReadableStream({
        start(controller) {
          controller.error(new Error('read through the stream'))
        },
      }),
      text: () => Promise.resolve('payload'),
      json: () => Promise.resolve('payload'),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode('payload').buffer),
    }

    await expect(readText(response)).resolves.toBe('payload')
    await expect(readBytes(response)).resolves.toEqual(new TextEncoder().encode('payload'))
  })

  // A stream a script built can yield anything: text() refuses a chunk that is not bytes, and so does reading it here,
  // rather than returning what copying it into bytes would make of it.
  it('refuses a chunk that is not a Uint8Array, as text() does', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ab').buffer)
        controller.enqueue(new TextEncoder().encode('cd').buffer)
        controller.close()
      },
    })

    await expect(readText(new Response(stream))).rejects.toBeInstanceOf(TypeError)
  })
})
