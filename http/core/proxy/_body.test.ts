import { once } from 'node:events'
import { PassThrough } from 'node:stream'

import { Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ErrHTTPBadRequest, ErrHTTPGatewayTimeout } from '../error/http.js'
import { relay, watchUpload } from './_body.js'
import { rejection, streamOf } from './proxy.testkit.js'

const ENCODER = new TextEncoder()

// A reader loop, not `Response`: the error a stream fails with reaches the caller as it is.
async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      return Buffer.concat(parts).toString()
    }
    parts.push(value)
  }
}

async function collect(readable: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of readable) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

// A turn of the event loop: the streams under test move in memory and settle by then. It names no stretch of time.
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

describe('watchUpload', () => {
  it('passes a body as long as it declared, and counts each chunk taken', async () => {
    let chunks = 0
    const watched = watchUpload(streamOf('ab', 'cde'), 5, () => chunks++)

    expect(await readAll(watched)).toBe('abcde')
    expect(chunks).toBe(2)
  })

  it('passes a body of no declared length whatever its size', async () => {
    expect(await readAll(watchUpload(streamOf('ab', 'cde', 'f'), undefined, () => undefined))).toBe('abcdef')
  })

  it('passes an empty body that declared 0', async () => {
    expect(await readAll(watchUpload(streamOf(), 0, () => undefined))).toBe('')
  })

  it('fails with a 400 on more bytes than declared, and does not count the chunk that went over', async () => {
    let chunks = 0
    const err = await rejection(readAll(watchUpload(streamOf('abc', 'def'), 4, () => chunks++)))

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
    expect((err as ErrHTTPBadRequest).statusCode).toBe(400)
    expect(chunks).toBe(1)
  })

  it('fails with a 400 on fewer bytes than declared', async () => {
    const err = await rejection(readAll(watchUpload(streamOf('abc'), 4, () => undefined)))

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
    expect((err as ErrHTTPBadRequest).statusCode).toBe(400)
  })

  it('fails with a 400 on a body that declared bytes and sent none', async () => {
    const err = await rejection(readAll(watchUpload(streamOf(), 1, () => undefined)))

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
  })

  it('fails with a 400 on a body that declared 0 and sent a byte', async () => {
    const err = await rejection(readAll(watchUpload(streamOf('a'), 0, () => undefined)))

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
  })

  it('fails with the error the body itself failed with', async () => {
    const boom = new Error('boom')
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(boom)
      },
    })

    expect(await rejection(readAll(watchUpload(failing, 3, () => undefined)))).toBe(boom)
  })
})

describe('watchUpload, once its reader or its length stops it', () => {
  function open(cancel: (reason: unknown) => Promise<void>): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start: controller => controller.enqueue(ENCODER.encode('abcdef')),
      cancel,
    })
  }

  it('cancels the body with the reason its reader gave', async () => {
    const reason = new Error('the answer came first')
    const cancelled = vi.fn(async () => undefined)

    await watchUpload(open(cancelled), undefined, () => undefined).cancel(reason)

    expect(cancelled).toHaveBeenCalledExactlyOnceWith(reason)
  })

  it('fails with the 400 of a wrong length when the body cannot be cancelled', async () => {
    const cancelled = vi.fn(() => Promise.reject(new Error('cannot cancel')))

    const err = await rejection(readAll(watchUpload(open(cancelled), 4, () => undefined)))

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
    expect(cancelled).toHaveBeenCalledTimes(1)
  })
})

describe('relay', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function sourceOf(): PassThrough {
    const source = new PassThrough()
    onTestFinished(() => {
      source.destroy()
    })
    return source
  }

  it('ends when its source ends, with every byte', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false })
    source.write('ab')
    source.end('cd')

    expect((await collect(answer)).toString()).toBe('abcd')
    expect(answer.readableEnded).toBe(true)
  })

  it('fails with the error its source failed with', async () => {
    const boom = new Error('boom')
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false })
    const failed = rejection(collect(answer))
    source.write('ab')
    await settle()
    source.destroy(boom)

    expect(await failed).toBe(boom)
  })

  it('destroys its source when it is destroyed', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false })

    answer.destroy()

    await once(source, 'close')
    expect(source.destroyed).toBe(true)
  })

  it('fails with a gateway timeout when its source stalls after a short chunk, and destroys the source', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: 5 * Second })
    const received: Buffer[] = []
    answer.on('data', (chunk: Buffer) => received.push(chunk))
    const failed = once(answer, 'error')

    source.write('abc')
    await settle()
    expect(Buffer.concat(received).toString()).toBe('abc')
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(5 * Second - 1)
    expect(answer.destroyed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    const [err] = await failed
    expect(err).toBeInstanceOf(ErrHTTPGatewayTimeout)
    expect((err as ErrHTTPGatewayTimeout).statusCode).toBe(504)
    expect(source.destroyed).toBe(true)
  })

  it('fails with a gateway timeout when its source never sends a byte', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: 5 * Second })
    const failed = once(answer, 'error')
    answer.resume()

    await vi.advanceTimersByTimeAsync(5 * Second)

    const [err] = await failed
    expect(err).toBeInstanceOf(ErrHTTPGatewayTimeout)
  })

  it('never times out a reader that stopped reading with its buffer full, and reads on once it resumes', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: 5 * Second })
    const head = Buffer.alloc(64 * 1024, 'a')

    // The reader asks for data, then takes none: the first chunk fills its buffer.
    answer.read(0)
    source.write(head)
    source.end('tail')
    await settle()
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(60 * Minute)
    expect(answer.destroyed).toBe(false)

    const rest = await collect(answer)
    expect(rest.equals(Buffer.concat([head, Buffer.from('tail')]))).toBe(true)
  })

  it('ends without an error when closing aborts, with what it had sent, and destroys the source', async () => {
    const closing = new AbortController()
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false, closing: closing.signal })
    const read = collect(answer)

    source.write('abc')
    await settle()
    closing.abort()

    expect((await read).toString()).toBe('abc')
    expect(source.destroyed).toBe(true)
  })

  it('ends at once when closing had aborted already', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false, closing: AbortSignal.abort() })

    expect((await collect(answer)).length).toBe(0)
    expect(source.destroyed).toBe(true)
  })

  it('keeps every byte of a source that had ended when closing aborts', async () => {
    const closing = new AbortController()
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false, closing: closing.signal })

    // The source is read to its end, the answer not yet.
    answer.read(0)
    source.end('abc')
    await settle()
    closing.abort()

    expect((await collect(answer)).toString()).toBe('abc')
    expect(answer.errored).toBe(null)
  })

  it('arms no timer with an idleTimeout of false, however long its source keeps quiet', async () => {
    const source = sourceOf()
    const answer = relay(source, { idleTimeout: false })
    const received: Buffer[] = []
    answer.on('data', (chunk: Buffer) => received.push(chunk))

    expect(vi.getTimerCount()).toBe(0)
    source.write('abc')
    await settle()
    expect(Buffer.concat(received).toString()).toBe('abc')
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(60 * Minute)
    expect(answer.destroyed).toBe(false)
  })
})
