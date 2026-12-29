import { describe, expect, it } from 'vitest'

import { ErrBrewNotEventStream } from './errors.js'
import { eventsOf } from './events.js'

const encoder = new TextEncoder()
const headers = { 'content-type': 'text/event-stream' }

/** The events of a stream whose text is `body`. */
function read(body: string) {
  return Array.fromAsync(eventsOf(new Response(body, { headers })))
}

/** The events of a stream that arrives in these chunks. */
function readChunks(...chunks: Uint8Array[]) {
  const body = new ReadableStream<Uint8Array>({
    start: controller => {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })

  return Array.fromAsync(eventsOf(new Response(body, { headers })))
}

const fields = (events: Awaited<ReturnType<typeof read>>) => events.map(({ event, data, id }) => ({ event, data, id }))

describe('eventsOf', () => {
  it("reads each event's name, data and id, in order", async () => {
    const events = await read('event: order\ndata: one\nid: 1\n\nevent: end\ndata: two\nid: 2\n\n')

    expect(fields(events)).toEqual([
      { event: 'order', data: 'one', id: '1' },
      { event: 'end', data: 'two', id: '2' },
    ])
  })

  it('does not carry a name or an id over to the next event', async () => {
    const events = await read('event: order\nid: 1\ndata: one\n\ndata: two\n\n')

    expect(events[1]!.event).toBe(undefined)
    expect(events[1]!.id).toBe(undefined)
    expect(events[1]!.data).toBe('two')
  })

  it('keeps data as the text sent, and parses it with json()', async () => {
    const [event] = await read('data: 42\n\n')

    expect(event!.data).toBe('42')
    expect(event!.json()).toBe(42)
  })

  it('keeps a Unicode line separator inside data, since only a line break ends a line', async () => {
    const events = await read('data: {"text":"a\u2028b"}\n\n')

    expect(events.map(event => event.json())).toEqual([{ text: 'a\u2028b' }])
  })

  it('throws from json() on text that is not JSON, and reads the next event all the same', async () => {
    const read: string[] = []

    for await (const event of eventsOf(new Response('data: [DONE]\n\ndata: after\n\n', { headers }))) {
      if (event.data === '[DONE]') {
        expect(() => event.json()).toThrow(SyntaxError)
      }
      read.push(event.data)
    }

    expect(read).toEqual(['[DONE]', 'after'])
  })

  it('joins several data lines with a line break', async () => {
    const events = await read('data: one\ndata: two\ndata: \ndata: four\n\n')

    expect(fields(events)).toEqual([{ event: undefined, data: 'one\ntwo\n\nfour', id: undefined }])
  })

  it('gives no event for a comment, a retry, a block without data or an event the stream ended inside', async () => {
    const events = await read(': ping\n\nretry: 100\n\nevent: end\nid: 1\n\ndata: whole\n\ndata: cut\n')

    expect(fields(events)).toEqual([{ event: undefined, data: 'whole', id: undefined }])
  })

  it('reads a line end and a multi-byte character each cut between two chunks as one', async () => {
    const bytes = encoder.encode('data: 😀\r\ndata: x\r\n\r\n')
    const inCharacter = 8
    const inLineEnd = 11

    const events = await readChunks(
      bytes.subarray(0, inCharacter),
      bytes.subarray(inCharacter, inLineEnd),
      bytes.subarray(inLineEnd),
    )

    expect(fields(events)).toEqual([{ event: undefined, data: '😀\nx', id: undefined }])
  })

  it('reads a field with no space after its colon', async () => {
    const events = await read('event:order\ndata:42\nid:1\n\n')

    expect(fields(events)).toEqual([{ event: 'order', data: '42', id: '1' }])
  })

  it('accepts a content type that carries a charset', async () => {
    const res = new Response('data: one\n\n', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })

    expect((await Array.fromAsync(eventsOf(res))).map(event => event.data)).toEqual(['one'])
  })

  it('rejects a problem response, leaving its body to be read', async () => {
    const res = new Response('{"status":404}', {
      status: 404,
      headers: { 'content-type': 'application/problem+json' },
    })

    const err: unknown = await eventsOf(res)
      .next()
      .catch((error: unknown) => error)

    expect(err).toBeInstanceOf(ErrBrewNotEventStream)
    expect((err as ErrBrewNotEventStream).code).toBe('ERR_BREW_NOT_EVENT_STREAM')
    expect((err as ErrBrewNotEventStream).message).toContain('404')
    expect((err as ErrBrewNotEventStream).message).toContain('application/problem+json')
    expect(await res.json()).toEqual({ status: 404 })
  })

  it.each([
    ['no content type', new Response(encoder.encode('data: one\n\n'))],
    [
      'a type that only starts like an event stream',
      new Response('data: one\n\n', { headers: { 'content-type': 'text/event-stream+json' } }),
    ],
  ])('rejects a response with %s', async (_case, res) => {
    await expect(eventsOf(res).next()).rejects.toBeInstanceOf(ErrBrewNotEventStream)
  })

  it('cancels the body when the loop is left, so the connection is not held open', async () => {
    const cancelled = Promise.withResolvers<void>()
    const body = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(encoder.encode('data: one\n\n')),
      cancel: () => cancelled.resolve(),
    })

    for await (const event of eventsOf(new Response(body, { headers }))) {
      expect(event.data).toBe('one')
      break
    }

    await cancelled.promise
  })

  it('lets the caller cancel the body afterwards, whether the stream ended or the loop was left', async () => {
    const ended = new Response('data: one\n\n', { headers })
    const left = new Response('data: one\n\ndata: two\n\n', { headers })

    await Array.fromAsync(eventsOf(ended))
    for await (const event of eventsOf(left)) {
      expect(event.data).toBe('one')
      break
    }

    await expect(ended.body!.cancel()).resolves.toBe(undefined)
    await expect(left.body!.cancel()).resolves.toBe(undefined)
  })

  it('leaves the loop at once when the response was cloned and its copy is still open', async () => {
    const body = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(encoder.encode('data: one\n\n')),
    })
    const res = new Response(body, { headers })
    const copy = res.clone()

    for await (const event of eventsOf(res)) {
      expect(event.data).toBe('one')
      break
    }

    await copy.body!.cancel()
  })

  it('gives no event for an event stream without a body, such as the answer to a HEAD', async () => {
    expect(await Array.fromAsync(eventsOf(new Response(null, { headers })))).toEqual([])
  })

  it('rejects with the error the body failed with, after the events before it', async () => {
    const err = new Error('lost')
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull: controller => {
        if (pulls++ === 0) {
          controller.enqueue(encoder.encode('data: one\n\n'))
        } else {
          controller.error(err)
        }
      },
    })
    const events = eventsOf(new Response(body, { headers }))

    expect((await events.next()).value?.data).toBe('one')
    await expect(events.next()).rejects.toBe(err)
  })
})
