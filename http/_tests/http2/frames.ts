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

  /** The `:status` of a HEADERS frame, when it is an indexed static-table entry (RFC 7541 App. A, 8 to 14); otherwise throws. */
  static status(frame: Frame): number {
    const first = frame.payload[0]
    const status = first === undefined ? undefined : INDEXED_STATUS[first - 0x88]
    if (frame.type !== FrameType.HEADERS || first === undefined || status === undefined) {
      throw new Error(
        `Cannot read a :status from the frame: type ${frame.type}, payload starts with 0x${first?.toString(16) ?? '(none)'}`,
      )
    }
    return status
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

/** Destroys every `RawSession` still open. Call it in `afterEach`. */
export function closeAllRaw(): void {
  for (const session of live) {
    session.close()
  }
  live.clear()
}
