import { Blob as NodeBlob } from 'node:buffer'

import { errMessage } from '@caffeinejs/std/err'

// The largest offset Node's `Blob.slice` takes: past it, Node aborts the process instead of throwing.
const LARGEST_SLICEABLE = 2 ** 32 - 1

// The most ranges one request is served, as Spring caps them: past it, the body goes out whole (RFC 9110 §14.2: a
// server MAY ignore Range).
const MOST_RANGES = 100

/**
 * The byte ranges a `Range` header asks of a body of `size` bytes, as RFC 9110 §14 reads it.
 *
 * Each `[first, last]` lies inside the body, in the order asked for, with those starting past its end left out, or
 * `'unsatisfiable'` when that leaves none. `undefined` when the body is to be sent whole: no header, another unit, a
 * malformed or reversed range, an empty body, more than 100 ranges, or ranges adding up to more than the body, which
 * only a broken client or an attack asks for (§14.2).
 */
export function byteRanges(
  header: string | undefined,
  size: number,
): ReadonlyArray<readonly [number, number]> | 'unsatisfiable' | undefined {
  if (header === undefined || size === 0) {
    return undefined
  }

  // The unit is compared without regard to case.
  const equals = header.indexOf('=')
  if (equals === -1 || header.slice(0, equals).toLowerCase() !== 'bytes') {
    return undefined
  }

  // Empty list elements are skipped, as a list's recipient must.
  const specs = header
    .slice(equals + 1)
    .split(',')
    .map(spec => spec.trim())
    .filter(spec => spec !== '')
  if (specs.length === 0 || specs.length > MOST_RANGES) {
    return undefined
  }

  const ranges: Array<readonly [number, number]> = []
  let total = 0

  for (const spec of specs) {
    const range = rangeOf(spec, size)

    if (range === undefined) {
      return undefined
    }

    if (range !== 'unsatisfiable') {
      ranges.push(range)
      total += range[1] - range[0] + 1
    }
  }

  if (ranges.length === 0) {
    return 'unsatisfiable'
  }

  return total > size ? undefined : ranges
}

// One range of a body of `size` bytes, `'unsatisfiable'` for one starting past its end, `undefined` for one that is
// malformed or reversed.
function rangeOf(spec: string, size: number): readonly [number, number] | 'unsatisfiable' | undefined {
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (match === null) {
    return undefined
  }

  const [, first, last] = match

  // A suffix: the last bytes of the body, all of it when it asks for more than there is.
  if (first === '') {
    if (last === '') {
      return undefined
    }

    const length = Number(last)
    return length === 0 ? 'unsatisfiable' : [Math.max(size - length, 0), size - 1]
  }

  if (last !== '' && decimalLess(last, first)) {
    return undefined
  }

  const start = Number(first)

  if (start >= size) {
    return 'unsatisfiable'
  }

  return [start, last === '' ? size - 1 : Math.min(Number(last), size - 1)]
}

// Whether one string of digits names a smaller number than another, compared exactly: past 2 ** 53, two different
// numbers can convert to the same one.
function decimalLess(a: string, b: string): boolean {
  const x = a.replace(/^0+/, '')
  const y = b.replace(/^0+/, '')

  return x.length === y.length ? x < y : x.length < y.length
}

/** A `multipart/byteranges` body, and its length in bytes. */
export interface MultipartByteRanges {
  /** The body: a `Blob`'s ranges are read from it as the body is read, and a range of bytes is copied. */
  readonly body: ReadableStream<Uint8Array>
  /** Its length in bytes, for `Content-Length`. */
  readonly length: number
}

/**
 * Several ranges of `body` as one `multipart/byteranges` body, laid out as RFC 9110 §14.6 has it.
 *
 * Each part opens with the boundary's delimiter, names `type` and its range, and holds its bytes after a blank line;
 * the close delimiter ends the body. `type` and `boundary` are written as given, so neither may hold a line break.
 * Cancelling the body cancels the slice being read.
 *
 * Each `[first, last]` is whole bytes inside the body, `0 <= first <= last < size`, as {@link byteRanges} returns
 * them.
 *
 * @throws {@link RangeError} for a range that is not, and for a range of a `Blob` ending at byte `2 ** 32 - 1` or
 * later: Node cannot cut a part out of a `Blob` past 4 GiB, and aborts the process when asked to.
 */
export function multipartByteRanges(
  body: NodeBlob | Uint8Array<ArrayBuffer>,
  ranges: ReadonlyArray<readonly [number, number]>,
  type: string,
  boundary: string,
): MultipartByteRanges {
  const size = body instanceof NodeBlob ? body.size : body.byteLength
  const encoder = new TextEncoder()
  const parts: Array<NodeBlob | Uint8Array> = []
  let length = 0
  const add = (part: NodeBlob | Uint8Array): void => {
    parts.push(part)
    length += part instanceof NodeBlob ? part.size : part.byteLength
  }

  for (const [start, end] of ranges) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end >= size) {
      throw new RangeError(
        errMessage(`Cannot cut bytes ${start}-${end} out of a body of ${size} bytes: the range is not inside it`)
          .solutions('Pass whole byte offsets with 0 <= first <= last < size, as byteRanges() returns them')
          .build(),
      )
    }

    if (body instanceof NodeBlob && end + 1 > LARGEST_SLICEABLE) {
      throw new RangeError(
        errMessage(`Cannot slice bytes ${start}-${end} of a Blob: Node takes offsets up to ${LARGEST_SLICEABLE} only`)
          .solutions('Send a Blob past 4 GiB whole, without ranges, as Attachment() does')
          .build(),
      )
    }

    add(
      encoder.encode(`--${boundary}\r\nContent-Type: ${type}\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`),
    )
    // A range of bytes is copied: a reader handed a view would reach the whole buffer around it. A `Buffer`'s `slice` is
    // a view, so the copy is made from one.
    add(body instanceof NodeBlob ? body.slice(start, end + 1) : new Uint8Array(body.subarray(start, end + 1)))
    add(encoder.encode('\r\n'))
  }

  add(encoder.encode(`--${boundary}--\r\n`))

  return { body: concatenated(parts), length }
}

// `parts` one after another, as one stream. A `Blob` is streamed rather than joined into one: Bun's `new Blob(parts)`
// drops the parts a file backs.
function concatenated(parts: ReadonlyArray<NodeBlob | Uint8Array>): ReadableStream<Uint8Array> {
  let next = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (reader !== undefined) {
          const { done, value } = await reader.read()
          if (!done) {
            controller.enqueue(value)
            return
          }
          reader = undefined
        }

        const part = parts[next++]
        if (part === undefined) {
          controller.close()
          return
        }
        if (!(part instanceof NodeBlob)) {
          controller.enqueue(part)
          return
        }
        reader = (part.stream() as ReadableStream<Uint8Array>).getReader()
      }
    },
    cancel: reason => reader?.cancel(reason),
  })
}
