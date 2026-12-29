import { fc, it } from '@fast-check/vitest'
import { createParser, type EventSourceMessage } from 'eventsource-parser'
import { describe, expect } from 'vitest'

import { eventsOf } from './events.js'

/** The characters of the generated values, among them a space, a colon, a two-byte one and a four-byte one. */
const char = fc.constantFrom(...'aZ09 :;{}"[]-_.ø€😀'.match(/./gu)!)
const value = fc.string({ unit: char, maxLength: 8 })
const name = fc.string({ unit: char, minLength: 1, maxLength: 8 })

const line = fc.oneof(
  value.map(v => `data: ${v}`),
  name.map(v => `event: ${v}`),
  value.map(v => `id: ${v}`),
  fc.nat({ max: 99999 }).map(n => `retry: ${n}`),
  value.map(v => `: ${v}`),
  fc.constant(''),
)

/** The bytes of a stream of such lines, cut anywhere. */
const stream = fc
  .record({
    lines: fc.array(line, { maxLength: 20 }),
    end: fc.constantFrom('\n', '\r\n'),
    sizes: fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 20 }),
  })
  .map(({ lines, end, sizes }) => {
    const text = lines.map(l => `${l}${end}`).join('')
    const bytes = new TextEncoder().encode(text)
    const chunks: Uint8Array[] = []
    for (let offset = 0, i = 0; offset < bytes.length; i++) {
      const size = sizes[i % sizes.length]!
      chunks.push(bytes.subarray(offset, offset + size))
      offset += size
    }

    return { text, chunks }
  })

describe('eventsOf', () => {
  it.prop([stream])(
    'reads the name, data and id eventsource-parser reads, however the bytes are cut',
    async ({ text, chunks }) => {
      const expected: Array<{ event: string | undefined; data: string; id: string | undefined }> = []
      createParser({
        onEvent: ({ event, data, id }: EventSourceMessage) => expected.push({ event, data, id }),
      }).feed(text)

      const body = new ReadableStream<Uint8Array>({
        start: controller => {
          for (const chunk of chunks) {
            controller.enqueue(chunk)
          }
          controller.close()
        },
      })
      const res = new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      const actual = await Array.fromAsync(eventsOf(res))

      expect(actual.map(({ event, data, id }) => ({ event, data, id }))).toEqual(expected)
    },
  )
})
