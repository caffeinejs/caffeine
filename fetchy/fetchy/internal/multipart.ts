import { ErrFetchyInvalidMultipartBody } from '../errors.js'

// The escapes and line breaks of the HTML multipart/form-data encoding, as fetch and undici write them, so a server
// that takes their uploads takes these.
function escapeQuoted(value: string): string {
  return value.replaceAll('\n', '%0A').replaceAll('\r', '%0D').replaceAll('"', '%22')
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\r?\n|\r/g, '\r\n')
}

function newBoundary(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))

  return `----fetchy-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Encodes a `FormData` of any implementation as `multipart/form-data`, under a new random boundary, as undici's fetch
 * does apart from that boundary.
 *
 * `parts` joined in order are the body. A `Blob` part is handed over as it is, unread.
 *
 * @throws {@link ErrFetchyInvalidMultipartBody} for a part that is neither a string nor a `Blob` of the global class.
 */
export function encodeMultipart(form: FormData): { contentType: string; parts: (string | Blob)[] } {
  const boundary = newBoundary()
  const parts: (string | Blob)[] = []

  for (const [name, value] of form as Iterable<[unknown, unknown]>) {
    const disposition = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuoted(normalizeLineBreaks(String(name)))}"`

    if (typeof value === 'string') {
      parts.push(`${disposition}\r\n\r\n${normalizeLineBreaks(value)}\r\n`)
      continue
    }

    // One of another implementation has neither a size nor a stream to read as a Blob's, and goes into a Blob as text.
    if (!(value instanceof Blob)) {
      throw new ErrFetchyInvalidMultipartBody(value, String(name))
    }

    // FormData names a Blob that is not a File "blob". As undici's fetch does, a File named '' gets no filename, which
    // makes it a text part.
    const filename = value instanceof File ? value.name : 'blob'

    parts.push(
      `${disposition}${filename ? `; filename="${escapeQuoted(filename)}"` : ''}\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`,
      value,
      '\r\n',
    )
  }

  parts.push(`--${boundary}--\r\n`)

  return { contentType: `multipart/form-data; boundary=${boundary}`, parts }
}
