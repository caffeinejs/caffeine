import type { FetchyResponse } from '../response.js'

// A body's bytes. A native Response is read through its body's reader: Chromium rejects arrayBuffer(), text() and
// json() of one built from a stream with its own TypeError, which hides the stream's error, such as maxResponseSize's.
// A body already read, a response with none, and a response of another kind take arrayBuffer(), which refuses the
// first as the platform does.
export async function readBytes(response: FetchyResponse): Promise<Uint8Array> {
  if (!(response instanceof Response) || response.body === null || response.bodyUsed) {
    return new Uint8Array(await response.arrayBuffer())
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0

  for (;;) {
    const { done, value } = await reader.read()

    if (done) {
      break
    }

    // As text() does: a stream a script built may yield anything, and copied as bytes it would read as something else.
    if (!((value as unknown) instanceof Uint8Array)) {
      await reader.cancel().catch(() => undefined)
      throw new TypeError('Cannot read the response body: its stream gave a chunk that is not a Uint8Array')
    }

    chunks.push(value)
    length += value.byteLength
  }

  if (chunks.length === 1) {
    return chunks[0]
  }

  const bytes = new Uint8Array(length)
  let offset = 0

  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  return bytes
}

// A body's text, decoded as text() decodes it: UTF-8, a leading byte order mark dropped. A response that readBytes
// does not read through its reader takes its own text().
export async function readText(response: FetchyResponse): Promise<string> {
  if (!(response instanceof Response) || response.body === null || response.bodyUsed) {
    return response.text()
  }

  return new TextDecoder().decode(await readBytes(response))
}
