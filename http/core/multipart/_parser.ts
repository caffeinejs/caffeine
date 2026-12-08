import { Buffer } from 'node:buffer'

import { formatBytes, KiB } from '@caffeinejs/std/bytes'

import { ErrMultipartLimit, ErrMultipartMalformed } from './errors.js'

/** Where a {@link MultipartParser} hands what it reads. */
export interface PartSink {
  /** `block` is valid only during the call. */
  onHead(block: Uint8Array): void
  /** `chunk` is never empty, and the sink may keep it: a view of the chunk given to `write`, or a fresh copy. */
  onData(chunk: Uint8Array): void
  /** The part's delimiter line was read and is well formed: never on a delimiter whose line the body then refuses. */
  onPartEnd(): void
  /** The closing delimiter line was read, padding and CRLF or the end of input: every byte after it is ignored. */
  onEnd(): void
}

/** The largest header block of one part. */
const HEAD_LIMIT = 16 * KiB

const CR = 0x0d
const LF = 0x0a
const DASH = 0x2d
const SPACE = 0x20
const TAB = 0x09

// What every delimiter starts with, and what ends a header block.
const DELIMITER_START = new Uint8Array([CR, LF, DASH, DASH])
const HEAD_END = new Uint8Array([CR, LF, CR, LF])

const PREAMBLE = 0
const AFTER_DELIMITER = 1
const HEAD = 2
const BODY = 3
const EPILOGUE = 4
const CLOSING = 5

// Where the line after a delimiter is: right after it, after one `-`, in padding, after the CR that ends it. The rest
// of a closing delimiter's line is in padding or after its CR.
const LINE_START = 0
const LINE_DASH = 1
const LINE_PADDING = 2
const LINE_CR = 3

/**
 * Reads a multipart body as it arrives, chunk by chunk, and hands each part's header block and body bytes to a
 * {@link PartSink}. Strict: CRLF ends a line, a delimiter line carries nothing but padding, the closing one too, and a
 * body must reach its closing delimiter. The delimiter is found by the runtime's own search, at most its length times the bytes written.
 *
 * After a throw the parser is dead: the caller never calls it again.
 */
export class MultipartParser {
  /** `CRLF--boundary`: a boundary holds no CR, so CR is its first byte only. */
  readonly #delimiter: Uint8Array
  readonly #sink: PartSink

  #state = PREAMBLE
  /**
   * How many bytes of the delimiter are matched, across writes. The preamble and a part's body start as if its CRLF
   * were read: the CRLF that ends a part's headers may start a delimiter (RFC 2046 §5.1.1).
   */
  #matched = 2
  /** How many of the matched bytes were not this body's: the CRLF a match started with before the body began. */
  #lent = 2
  #line = LINE_START
  /** A part's delimiter was read, and the part ends once the line after it is known good. */
  #partOpen = false
  /** The header block being gathered, its terminating CRLF CRLF included once read. */
  #head: Uint8Array | undefined
  #headLength = 0
  /** How many bytes of CRLF CRLF end the block read so far; it starts after the CRLF of the delimiter line. */
  #headMatched = 2

  constructor(boundary: string, sink: PartSink) {
    this.#delimiter = new TextEncoder().encode(`\r\n--${boundary}`)
    this.#sink = sink
  }

  /** @throws ErrMultipartMalformed, ErrMultipartLimit, and whatever the sink throws */
  write(chunk: Uint8Array): void {
    let at = 0
    while (at < chunk.length) {
      switch (this.#state) {
        case PREAMBLE:
        case BODY:
          at = this.#search(chunk, at)
          break
        case AFTER_DELIMITER:
          at = this.#afterDelimiter(chunk, at)
          break
        case HEAD:
          at = this.#gatherHead(chunk, at)
          break
        case CLOSING:
          at = this.#afterClose(chunk, at)
          break
        default:
          return
      }
    }
  }

  /** @throws ErrMultipartMalformed when the closing delimiter was not read */
  end(): void {
    // A closing delimiter line may end with the input, after its padding; a CR there begins a CRLF it never ends.
    if (this.#state === CLOSING) {
      if (this.#line !== LINE_PADDING) {
        throw new ErrMultipartMalformed('it ends inside its closing boundary line')
      }
      this.#state = EPILOGUE
      this.#endPart()
      this.#sink.onEnd()
      return
    }
    if (this.#state !== EPILOGUE) {
      throw new ErrMultipartMalformed('it ends before its closing boundary')
    }
  }

  // Looks for the delimiter from `from`, handing the body bytes before it to the sink; where to go on from.
  #search(chunk: Uint8Array, from: number): number {
    const delimiter = this.#delimiter
    const size = delimiter.length
    const length = chunk.length
    const body = this.#state === BODY
    let matched = this.#matched
    let at = from
    let start = from

    // A match that began in an earlier chunk.
    if (matched > 0) {
      while (at < length && matched < size && chunk[at] === delimiter[matched]) {
        at++
        matched++
      }
      if (matched === size) {
        return this.#delimited(at)
      }
      if (at === length) {
        this.#matched = matched
        return length
      }
      // It failed: what it matched of this body was data, and the byte that broke it is tested again.
      if (body && matched > this.#lent) {
        this.#sink.onData(delimiter.slice(this.#lent, matched))
      }
      this.#lent = 0
      start = at
    }

    // The delimiter whole, found natively: a view of the chunk, no copy.
    const view = Buffer.from(chunk.buffer, chunk.byteOffset, length)
    // Its first four bytes are searched first: a chunk without them holds no whole delimiter.
    const prefix = view.indexOf(DELIMITER_START, at)
    const found = prefix === -1 ? -1 : view.indexOf(delimiter, prefix)
    if (found !== -1) {
      if (body && found > start) {
        this.#sink.onData(chunk.subarray(start, found))
      }
      return this.#delimited(found + size)
    }

    // None whole: the chunk may end in the start of one, which begins at a CR among its last bytes.
    let end = length
    matched = 0
    for (let cr = chunk.indexOf(CR, Math.max(at, length - size + 1)); cr !== -1; cr = chunk.indexOf(CR, cr + 1)) {
      if (startsDelimiter(chunk, cr, delimiter)) {
        end = cr
        matched = length - cr
        break
      }
    }

    if (body && end > start) {
      this.#sink.onData(start === 0 && end === length ? chunk : chunk.subarray(start, end))
    }
    this.#matched = matched
    return length
  }

  // A full delimiter ends at `at`: the part being read, if any, ends once the rest of its line is read.
  #delimited(at: number): number {
    this.#partOpen = this.#state === BODY
    this.#state = AFTER_DELIMITER
    this.#matched = 0
    this.#lent = 0
    this.#line = LINE_START
    return at
  }

  // The rest of the delimiter line: `--` for the closing delimiter, or padding then CRLF.
  #afterDelimiter(chunk: Uint8Array, from: number): number {
    for (let at = from; at < chunk.length; at++) {
      const byte = chunk[at]
      switch (this.#line) {
        case LINE_START:
          if (byte === DASH) {
            this.#line = LINE_DASH
          } else if (byte === SPACE || byte === TAB) {
            this.#line = LINE_PADDING
          } else if (byte === CR) {
            this.#line = LINE_CR
          } else {
            throw lineMalformed()
          }
          break
        case LINE_DASH:
          if (byte !== DASH) {
            throw lineMalformed()
          }
          this.#state = CLOSING
          this.#line = LINE_PADDING
          return at + 1
        case LINE_PADDING:
          if (byte === CR) {
            this.#line = LINE_CR
          } else if (byte !== SPACE && byte !== TAB) {
            throw lineMalformed()
          }
          break
        default:
          if (byte !== LF) {
            throw lineMalformed()
          }
          this.#endPart()
          this.#state = HEAD
          this.#headLength = 0
          this.#headMatched = 2
          return at + 1
      }
    }
    return chunk.length
  }

  // The rest of the closing delimiter's line: padding, then CRLF before the epilogue.
  #afterClose(chunk: Uint8Array, from: number): number {
    for (let at = from; at < chunk.length; at++) {
      const byte = chunk[at]
      if (this.#line === LINE_PADDING) {
        if (byte === CR) {
          this.#line = LINE_CR
        } else if (byte !== SPACE && byte !== TAB) {
          throw lineMalformed()
        }
        continue
      }
      if (byte !== LF) {
        throw lineMalformed()
      }
      this.#state = EPILOGUE
      this.#endPart()
      this.#sink.onEnd()
      return chunk.length
    }
    return chunk.length
  }

  // The delimiter line after a part was read whole: the part ends.
  #endPart(): void {
    if (this.#partOpen) {
      this.#partOpen = false
      this.#sink.onPartEnd()
    }
  }

  // Gathers one part's header block up to the empty line that ends it.
  #gatherHead(chunk: Uint8Array, from: number): number {
    // A block that is whole in this chunk is handed over as a view of it, with no copy to the scratch.
    if (this.#headLength === 0 && this.#headMatched === 2) {
      if (chunk[from] === CR && chunk[from + 1] === LF) {
        return this.#headRead(chunk.subarray(from, from), from + 2)
      }
      // Searched no further than the largest block and its end: past that, `#scanHead` refuses it.
      const window = Math.min(chunk.length - from, HEAD_LIMIT + 4)
      const found = Buffer.from(chunk.buffer, chunk.byteOffset + from, window).indexOf(HEAD_END)
      if (found !== -1) {
        return this.#headRead(chunk.subarray(from, from + found), from + found + 4)
      }
    }
    return this.#scanHead(chunk, from)
  }

  // Gathers the block byte by byte into the scratch, across chunks.
  #scanHead(chunk: Uint8Array, from: number): number {
    const head = (this.#head ??= new Uint8Array(HEAD_LIMIT + 4))

    for (let at = from; at < chunk.length; at++) {
      const byte = chunk[at]
      let matched = this.#headMatched
      if (byte === CR) {
        matched = matched === 0 || matched === 2 ? matched + 1 : 1
      } else if (byte === LF) {
        matched = matched === 1 || matched === 3 ? matched + 1 : 0
      } else {
        matched = 0
      }

      const length = this.#headLength + 1
      // The bytes before an open CRLF CRLF are the block's for sure.
      if (length - matched > HEAD_LIMIT) {
        throw new ErrMultipartLimit(
          'partHeaders',
          `The headers of a part in the multipart body are larger than ${formatBytes(HEAD_LIMIT)}`,
        )
      }
      head[this.#headLength] = byte
      this.#headLength = length
      this.#headMatched = matched

      if (matched === 4) {
        // Without the CRLF that ends the last line and the empty line; an empty first line leaves an empty block.
        return this.#headRead(head.subarray(0, Math.max(0, length - 4)), at + 1)
      }
    }
    return chunk.length
  }

  // A part's header block is read whole: its body follows, as if the CRLF that ended its headers were its first bytes.
  #headRead(block: Uint8Array, next: number): number {
    this.#state = BODY
    this.#matched = 2
    this.#lent = 2
    this.#sink.onHead(block)
    return next
  }
}

// Whether `chunk` from `at` to its end is the start of `delimiter`.
function startsDelimiter(chunk: Uint8Array, at: number, delimiter: Uint8Array): boolean {
  for (let i = at; i < chunk.length; i++) {
    if (chunk[i] !== delimiter[i - at]) {
      return false
    }
  }
  return true
}

function lineMalformed(): ErrMultipartMalformed {
  return new ErrMultipartMalformed('a boundary line carries more than the boundary')
}
