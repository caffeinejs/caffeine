import type { ByteSize } from '@caffeinejs/std/bytes'
import { errMessage } from '@caffeinejs/std/err'

import { ErrInvalidPayloadType, isBytes } from '../server/answer.js'
import { kindOf } from '../server/error.js'

/** An event already encoded: its id readable, its bytes reachable only as a copy. */
export class Frame {
  readonly #bytes: Uint8Array
  constructor(
    readonly id: string | undefined,
    bytes: Uint8Array,
  ) {
    this.#bytes = bytes
  }

  /** Whether `value` is a frame, told by its brand: none of its traps or getters run. */
  static is(value: unknown): value is Frame {
    return typeof value === 'object' && value !== null && #bytes in value
  }

  /** A copy of the event's bytes: each delivery gets its own, so no reader changes what another receives. */
  bytes(): Uint8Array {
    return this.#bytes.slice()
  }

  get size(): ByteSize {
    return this.#bytes.byteLength
  }
}

const ENCODER = new TextEncoder()
const LINE_BREAK = /\r\n|\r|\n/
const FIELDS = new Set<string>(['comment', 'event', 'id', 'retry', 'data'])

/** The event-stream text of one event. */
export function encodeEvent(message: unknown): string {
  return encode(message).text
}

/** The same event as a frame, its id and its bytes taken from one reading of `message`. */
export function encodeFrame(message: unknown): Frame {
  const { text, id } = encode(message)
  return new Frame(id, ENCODER.encode(text))
}

function refusal(first: string, solution: string): ErrInvalidPayloadType {
  return new ErrInvalidPayloadType(
    errMessage(`Cannot send a server-sent event: ${first}`)
      .solutions(solution)
      .reference('@caffeinejs/http', ErrInvalidPayloadType)
      .build(),
  )
}

function unreadable(): ErrInvalidPayloadType {
  return refusal('reading it failed', 'Yield a plain object whose members are values')
}

/** Whether `message` is a plain event object; refused when finding out throws. */
function isPlainEvent(message: unknown): message is Record<PropertyKey, unknown> {
  try {
    return isPlainObject(message)
  } catch {
    // The error is dropped: it may quote a value.
    throw unreadable()
  }
}

function dataLines(text: string): string {
  if (text.indexOf('\r') === -1 && text.indexOf('\n') === -1) {
    return `data: ${text}\n`
  }

  let lines = ''
  for (const part of text.split(LINE_BREAK)) {
    lines += `data: ${part}\n`
  }
  return lines
}

/** Whether `value` is an object literal or an object with no prototype. */
export function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function encode(message: unknown): { readonly text: string; readonly id: string | undefined } {
  if (typeof message === 'string') {
    return { text: `${dataLines(message)}\n`, id: undefined }
  }

  if (!isPlainEvent(message)) {
    const kind = message === undefined ? 'undefined' : kindOf(message)
    throw refusal(
      `it is ${kind}, not text or a plain event object`,
      'Yield a string, or an event such as { data: value }',
    )
  }

  let keys: (string | symbol)[]
  let comment: unknown
  let event: unknown
  let id: unknown
  let retry: unknown
  let data: unknown
  try {
    keys = Reflect.ownKeys(message)
    comment = keys.includes('comment') ? Reflect.get(message, 'comment') : undefined
    event = keys.includes('event') ? Reflect.get(message, 'event') : undefined
    id = keys.includes('id') ? Reflect.get(message, 'id') : undefined
    retry = keys.includes('retry') ? Reflect.get(message, 'retry') : undefined
    data = keys.includes('data') ? Reflect.get(message, 'data') : undefined
  } catch {
    // The error is dropped: it may quote a value.
    throw unreadable()
  }

  for (const key of keys) {
    if (typeof key === 'symbol' || !FIELDS.has(key)) {
      throw refusal(
        'it has a member that is not "data", "event", "id", "retry" or "comment"',
        "Wrap the value as the event's data: yield { data: value }",
      )
    }
  }

  let text = ''
  let wrote = false
  let sentID: string | undefined

  if (comment !== undefined) {
    if (typeof comment !== 'string') {
      throw refusal('"comment" must be a string', 'Give the comment as text')
    }
    for (const part of comment.split(LINE_BREAK)) {
      text += `: ${part}\n`
    }
    wrote = true
  }

  if (event !== undefined) {
    if (typeof event !== 'string' || event.includes('\r') || event.includes('\n')) {
      throw refusal(
        '"event" must be a string without a line break',
        'Give the event a name of one line, such as "message"',
      )
    }
    text += `event: ${event}\n`
    wrote = true
  }

  if (id !== undefined) {
    if (typeof id !== 'string' || id.includes('\r') || id.includes('\n') || id.includes('\0')) {
      throw refusal(
        '"id" must be a string without a line break or a NUL',
        'Give the event an id of one line, such as a sequence number as text',
      )
    }
    text += `id: ${id}\n`
    sentID = id
    wrote = true
  }

  if (retry !== undefined) {
    if (typeof retry !== 'number' || !Number.isFinite(retry) || retry < 0 || !Number.isSafeInteger(Math.ceil(retry))) {
      throw refusal('"retry" must be a duration of 0 or more', 'Give a duration such as 5 * Second')
    }
    text += `retry: ${Math.ceil(retry)}\n`
    wrote = true
  }

  if (data !== undefined) {
    if (typeof data === 'string') {
      text += dataLines(data)
    } else {
      text += `data: ${jsonOf(data)}\n`
    }
    wrote = true
  }

  if (!wrote) {
    throw refusal('it has no member', 'Give the event data, an id, a retry or a comment')
  }

  return { text: `${text}\n`, id: sentID }
}

function jsonOf(data: unknown): string {
  let json: string | undefined
  if (!isBytes(data)) {
    try {
      json = JSON.stringify(data)
    } catch {
      // The error is dropped: it may quote a value.
    }
  }
  if (json === undefined) {
    throw refusal('"data" has no JSON form', 'Give data a string or a value JSON.stringify accepts')
  }
  return json
}
