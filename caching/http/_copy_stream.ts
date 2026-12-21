import type { Transformer } from 'node:stream/web'

import { type ByteSize, KiB } from '@caffeinejs/std/bytes'

const BLOCK_SIZE = 64 * KiB

// What becomes of the copy of a stream: one of the two is called, once. Neither when nobody reads or cancels it.
export interface StreamCopy {
  // The stream was read to its end within the limit. Awaited before the reader sees that end.
  whole(body: Uint8Array): Promise<void>
  // The copy passed the limit, or the stream failed or was cancelled before its end.
  lost(reason: 'entry-too-large' | 'stream'): void
}

// `source` as it is, copied as it is read. Past `limit` the copy is dropped and the stream goes on.
export function copyStream(
  source: ReadableStream<Uint8Array>,
  limit: ByteSize,
  copy: StreamCopy,
): ReadableStream<Uint8Array> {
  let blocks: Buffer[] | undefined = []
  let size = 0

  // A copy, in blocks: the source may write its next chunk into the same buffer, and a stream of small chunks holds no
  // more than its bytes. No block is larger than what the limit has left.
  function keep(held: Buffer[], chunk: Uint8Array): void {
    for (let at = 0; at < chunk.byteLength;) {
      const used = size % BLOCK_SIZE
      if (used === 0) {
        held.push(Buffer.allocUnsafe(Math.min(BLOCK_SIZE, limit - size)))
      }

      const part = chunk.subarray(at, at + BLOCK_SIZE - used)
      held[held.length - 1].set(part, used)
      at += part.byteLength
      size += part.byteLength
    }
  }

  function lose(reason: 'entry-too-large' | 'stream'): void {
    if (blocks !== undefined) {
      blocks = undefined
      copy.lost(reason)
    }
  }

  // Node's type: the global one that Bun's types declare leaves `cancel` out, which both runtimes call.
  const copier: Transformer<Uint8Array, Uint8Array> = {
    transform(chunk, controller) {
      if (blocks !== undefined) {
        // An earlier `onSend` hook may answer with a stream of text, sent as UTF-8. Measured before it is encoded.
        const text = typeof chunk === 'string'
        if (size + (text ? Buffer.byteLength(chunk) : chunk.byteLength) > limit) {
          lose('entry-too-large')
        } else {
          keep(blocks, text ? Buffer.from(chunk) : chunk)
        }
      }
      controller.enqueue(chunk)
    },
    async flush() {
      if (blocks !== undefined) {
        const body = Buffer.concat(blocks, size)
        blocks = undefined
        await copy.whole(body)
      }
    },
    // The source failed or the client left.
    cancel() {
      lose('stream')
    },
  }

  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(copier))
}
