import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

import { CERT, type Served } from './serve.js'

export const FrameType = {
  DATA: 0,
  HEADERS: 1,
  RST_STREAM: 3,
  SETTINGS: 4,
  PING: 6,
  GOAWAY: 7,
  WINDOW_UPDATE: 8,
  CONTINUATION: 9,
} as const

export const Flag = { END_STREAM: 0x1, ACK: 0x1, END_HEADERS: 0x4 } as const

export interface Frame {
  type: number
  flags: number
  streamID: number
  payload: Buffer
}

/** RFC 9113 §3.4: the client connection preface. */
const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1')

/** An RFC 7541 §5.1 integer with an `n`-bit prefix, its first byte carrying `flags` above the prefix. */
function integer(value: number, n: number, flags: number): Buffer {
  const max = (1 << n) - 1
  if (value < max) {
    return Buffer.from([flags | value])
  }
  const bytes = [flags | max]
  let rest = value - max
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

/** An RFC 7541 §5.2 string literal without Huffman coding, one byte per character: any byte value, `\r\n` and NUL included. */
function literal(text: string): Buffer {
  const bytes = Buffer.from(text, 'latin1')
  return Buffer.concat([integer(bytes.length, 7, 0), bytes])
}

/** Literal Header Field without Indexing, new name, no Huffman (RFC 7541 §6.2.2): any bytes, any order, any case. */
export function hpack(fields: readonly (readonly [name: string, value: string])[]): Buffer {
  return Buffer.concat(fields.flatMap(([name, value]) => [Buffer.from([0x00]), literal(name), literal(value)]))
}

/** An RFC 9113 §4.1 frame: the 9-byte header, then the payload. */
function frame(type: number, flags: number, streamID: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(9)
  header.writeUIntBE(payload.length, 0, 3)
  header[3] = type
  header[4] = flags
  header.writeUInt32BE(streamID, 5)
  return Buffer.concat([header, payload])
}

/** `:status` of the RFC 7541 Appendix A static-table entries 8 to 14, which a HEADERS frame indexes as 0x88 to 0x8e. */
const INDEXED_STATUS: readonly number[] = [200, 204, 206, 304, 400, 404, 500]

/** RFC 7541 Appendix B codes of the digits, as `[code, bit length]` by character. */
const HUFFMAN_DIGITS: Record<string, readonly [number, number]> = {
  '0': [0b00000, 5],
  '1': [0b00001, 5],
  '2': [0b00010, 5],
  '3': [0b011001, 6],
  '4': [0b011010, 6],
  '5': [0b011011, 6],
  '6': [0b011100, 6],
  '7': [0b011101, 6],
  '8': [0b011110, 6],
  '9': [0b011111, 6],
}

/** The status in a literal field's value (a length byte with the Huffman bit, then that many bytes; later fields follow), or `undefined` when it is not three digits. */
function literalStatus(value: Buffer): number | undefined {
  const head = value[0]
  if (head === undefined || value.length < 1 + (head & 0x7f)) {
    return undefined
  }
  const bytes = value.subarray(1, 1 + (head & 0x7f))
  const digits = (head & 0x80) === 0 ? bytes.toString('latin1') : huffmanDigits(bytes)
  return digits !== undefined && /^\d{3}$/.test(digits) ? Number(digits) : undefined
}

/** Decodes a Huffman string made only of digits, closed by fewer than 8 padding 1-bits; `undefined` for anything else. */
function huffmanDigits(bytes: Buffer): string | undefined {
  let out = ''
  let code = 0
  let length = 0
  for (const byte of bytes) {
    for (let bit = 7; bit >= 0; bit--) {
      code = (code << 1) | ((byte >> bit) & 1)
      length++
      const digit = Object.keys(HUFFMAN_DIGITS).find(
        key => HUFFMAN_DIGITS[key]![0] === code && HUFFMAN_DIGITS[key]![1] === length,
      )
      if (digit !== undefined) {
        out += digit
        code = 0
        length = 0
      }
    }
  }
  // What is left must be padding: only 1-bits, and fewer than 8 of them.
  return length < 8 && code === (1 << length) - 1 ? out : undefined
}

const live = new Set<RawSession>()

/** A client that writes HTTP/2 frames itself, for the requests `node:http2` refuses to send. */
export class RawSession {
  readonly #socket: Socket
  #buffer = Buffer.alloc(0)
  readonly #frames: Frame[] = []
  #closed: Error | undefined
  #wake: (() => void) | undefined

  private constructor(socket: Socket) {
    this.#socket = socket
    socket.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk])
      this.#parse()
      this.#notify()
    })
    socket.on('error', () => undefined)
    socket.on('close', () => {
      this.#closed = new Error('The connection closed before the frame arrived')
      this.#notify()
    })
    live.add(this)
  }

  /** Connects over TLS with ALPN `h2` under `h2`, in cleartext under `h2c`; writes the preface and an empty SETTINGS. */
  static async connect(served: Served): Promise<RawSession> {
    const url = new URL(served.origin)
    const port = Number(url.port)
    const socket = await new Promise<Socket>((resolve, reject) => {
      const connected =
        served.transport === 'h2'
          ? tlsConnect({ host: url.hostname, port, ALPNProtocols: ['h2'], ca: CERT }, () => resolve(connected))
          : netConnect({ host: url.hostname, port }, () => resolve(connected))
      connected.once('error', reject)
    })
    const session = new RawSession(socket)
    socket.write(Buffer.concat([PREFACE, frame(FrameType.SETTINGS, 0, 0, Buffer.alloc(0))]))
    return session
  }

  headers(streamID: number, fields: readonly (readonly [string, string])[], endStream: boolean): void {
    const flags = Flag.END_HEADERS | (endStream ? Flag.END_STREAM : 0)
    this.#socket.write(frame(FrameType.HEADERS, flags, streamID, hpack(fields)))
  }

  /** One DATA frame: `bytes` stays within the peer's maximum frame size, 16384 bytes by default. */
  data(streamID: number, bytes: Uint8Array, endStream: boolean): void {
    this.#socket.write(frame(FrameType.DATA, endStream ? Flag.END_STREAM : 0, streamID, bytes))
  }

  /**
   * The first frame on `streamID` (or on stream 0) whose type is in `types`, in arrival order. It acknowledges the
   * server's SETTINGS and PING meanwhile. Rejects once the connection has closed with no such frame.
   */
  async next(streamID: number, types: readonly number[]): Promise<Frame> {
    for (;;) {
      const at = this.#frames.findIndex(
        found => (found.streamID === streamID || found.streamID === 0) && types.includes(found.type),
      )
      if (at >= 0) {
        return this.#frames.splice(at, 1)[0]!
      }
      if (this.#closed !== undefined) {
        throw this.#closed
      }
      await new Promise<void>(resolve => (this.#wake = resolve))
    }
  }

  /**
   * The `:status` of a HEADERS frame whose first header field is either an indexed static-table entry (RFC 7541
   * App. A, 8 to 14) or a literal whose name is static index 8 (`:status`), with a plain or a digits-only Huffman
   * value; otherwise throws.
   */
  static status(frame: Frame): number {
    const first = frame.payload[0]
    if (frame.type === FrameType.HEADERS && first !== undefined) {
      const indexed = INDEXED_STATUS[first - 0x88]
      if (indexed !== undefined) {
        return indexed
      }
      // Literal with incremental indexing (0x40, 6-bit name index), without indexing (0x00) or never indexed (0x10),
      // the last two with a 4-bit name index.
      const nameIsStatus = (first & 0xc0) === 0x40 ? (first & 0x3f) === 8 : (first & 0xe0) === 0 && (first & 0x0f) === 8
      const literal = nameIsStatus ? literalStatus(frame.payload.subarray(1)) : undefined
      if (literal !== undefined) {
        return literal
      }
    }
    throw new Error(
      `Cannot read a :status from the frame: type ${frame.type}, payload starts with 0x${first?.toString(16) ?? '(none)'}`,
    )
  }

  /** The error code of an RST_STREAM frame, or of a GOAWAY frame (bytes 4 to 7). */
  static errorCode(frame: Frame): number {
    if (frame.type === FrameType.RST_STREAM) {
      return frame.payload.readUInt32BE(0)
    }
    if (frame.type === FrameType.GOAWAY) {
      return frame.payload.readUInt32BE(4)
    }
    throw new Error(`Cannot read an error code from a frame of type ${frame.type}`)
  }

  close(): void {
    live.delete(this)
    this.#socket.destroy()
  }

  #parse(): void {
    while (this.#buffer.length >= 9) {
      const length = this.#buffer.readUIntBE(0, 3)
      if (this.#buffer.length < 9 + length) {
        return
      }
      const received: Frame = {
        type: this.#buffer[3]!,
        flags: this.#buffer[4]!,
        streamID: this.#buffer.readUInt32BE(5) & 0x7fffffff,
        payload: this.#buffer.subarray(9, 9 + length),
      }
      this.#buffer = this.#buffer.subarray(9 + length)
      this.#frames.push(received)
      if ((received.flags & Flag.ACK) === 0) {
        if (received.type === FrameType.SETTINGS) {
          this.#socket.write(frame(FrameType.SETTINGS, Flag.ACK, 0, Buffer.alloc(0)))
        } else if (received.type === FrameType.PING) {
          this.#socket.write(frame(FrameType.PING, Flag.ACK, 0, received.payload))
        }
      }
    }
  }

  #notify(): void {
    const wake = this.#wake
    this.#wake = undefined
    wake?.()
  }
}

/** A well-formed request's fields, in the order RFC 9113 §8.3 asks for: pseudo-header fields first, then `extra`. */
export function requestFields(
  served: Served,
  method: string,
  path: string,
  extra: readonly (readonly [string, string])[] = [],
): [string, string][] {
  return [
    [':method', method],
    [':scheme', served.transport === 'h2' ? 'https' : 'http'],
    [':path', path],
    [':authority', new URL(served.origin).host],
    ...extra.map(([name, value]): [string, string] => [name, value]),
  ]
}

/**
 * The frames of stream `streamID` from the next one on, up to and including the first that carries END_STREAM, or a
 * RST_STREAM or a GOAWAY.
 */
export async function streamFrames(raw: RawSession, streamID: number): Promise<Frame[]> {
  const frames: Frame[] = []
  for (;;) {
    const frame = await raw.next(streamID, [
      FrameType.HEADERS,
      FrameType.CONTINUATION,
      FrameType.DATA,
      FrameType.RST_STREAM,
      FrameType.GOAWAY,
    ])
    frames.push(frame)
    if (
      frame.type === FrameType.RST_STREAM ||
      frame.type === FrameType.GOAWAY ||
      (frame.flags & Flag.END_STREAM) !== 0
    ) {
      return frames
    }
  }
}

/** The frames of the answer to a request of `fields` sent on stream 1 of a new raw session, which it closes. */
export async function answerFrames(served: Served, fields: readonly (readonly [string, string])[]): Promise<Frame[]> {
  const raw = await RawSession.connect(served)
  try {
    raw.headers(1, fields, true)
    return await streamFrames(raw, 1)
  } finally {
    raw.close()
  }
}

/** Destroys every `RawSession` still open. Call it in `afterEach`. */
export function closeAllRaw(): void {
  for (const session of live) {
    session.close()
  }
  live.clear()
}
