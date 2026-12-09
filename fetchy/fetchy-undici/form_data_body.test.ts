import { describe, expect, it } from 'vitest'

import { encodeFormData } from './form_data_body.js'

// A file part that holds `size` bytes and tells how many of them were read.
function countedFile(size: number) {
  let read = 0
  const file = Object.defineProperties(new File([], 'part.bin'), {
    size: { value: size },
    stream: {
      value: () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read === size) {
              controller.close()
              return
            }

            read = size
            controller.enqueue(new Uint8Array(size))
          },
        }),
    },
  }) as File

  return { file, read: () => read }
}

async function drain(body: AsyncIterable<Uint8Array>): Promise<number> {
  let bytes = 0

  for await (const chunk of body) {
    bytes += chunk.byteLength
  }

  return bytes
}

describe('encodeFormData()', () => {
  // `'abort'` fires once: a part whose read starts after it fired never hears of it, so the signal is checked first.
  it('does not read a part that starts after the call aborted', async () => {
    const { file, read } = countedFile(1024)
    const form = new FormData()
    form.append('file', file)
    const controller = new AbortController()
    controller.abort(new Error('cancelled by the user'))

    await expect(drain(encodeFormData(form, controller.signal).body)).rejects.toMatchObject({
      code: 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
    })
    expect(read()).toBe(0)
  })
})
