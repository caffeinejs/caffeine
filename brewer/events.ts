import { ErrBrewNotEventStream } from './errors.js'
import type { JSONOf } from './response.js'

/** One server-sent event, as `$events` reads it. */
export interface BrewEvent<N extends string | undefined = string | undefined, D = unknown> {
  /** The event's name, `undefined` when the server gave none. */
  readonly event: N
  /** The text the server sent. */
  readonly data: string
  readonly id: string | undefined
  /**
   * Parses `data`, typed to what the route sends. When the route sends text, it is `unknown`: read `data`.
   *
   * @throws SyntaxError when `data` is not JSON.
   */
  json(): JSONOf<D>
}

/** The events a client reads from a route that sends `E`, one member per event. */
export type BrewEventOf<E> = E extends unknown
  ? [DataOf<E>] extends [never]
    ? never
    : BrewEvent<NameOf<E>, DataOf<E>>
  : never

// `never` for an event without data, which `$events` skips.
type DataOf<E> = E extends string ? E : 'data' extends keyof E ? Exclude<E['data'], undefined> : never

type NameOf<E> = 'event' extends keyof E ? Extract<E['event'], string | undefined> : undefined

/** What the event streams among a route's answers send, `never` when it has none. */
// Asked of a responder only: a JSON body may hold a key of any name, such as a `Record<string, string>`.
export type SentBy<T> = 0 extends 1 & T
  ? never
  : T extends { respond(...args: never[]): unknown }
    ? '__events' extends keyof T
      ? NonNullable<T['__events']>
      : never
    : never

class SentEvent implements BrewEvent {
  constructor(
    readonly event: string | undefined,
    readonly data: string,
    readonly id: string | undefined,
  ) {}

  json(): unknown {
    return JSON.parse(this.data)
  }
}

// The fields a client reads: a comment, a `retry` and any other field do not match.
const FIELD = /^(data|event|id): ?(.*)$/s

// The client's `$events`, documented on `FileHelpers`: the body cut into lines, and an event yielded at each blank one.
export async function* eventsOf(
  response: Pick<Response, 'body' | 'headers' | 'status'>,
): AsyncGenerator<BrewEvent, void, void> {
  const contentType = response.headers.get('content-type')
  if (contentType?.split(';', 1)[0] !== 'text/event-stream') {
    throw new ErrBrewNotEventStream(response.status, contentType)
  }

  const reader = response.body?.getReader()
  if (reader === undefined) {
    return
  }

  const decoder = new TextDecoder()
  let rest = ''
  let event: string | undefined
  let data: string | undefined
  let id: string | undefined

  try {
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done) {
        return
      }

      const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
      rest = lines.pop()!

      for (const line of lines) {
        if (line === '') {
          if (data !== undefined) {
            yield new SentEvent(event, data, id)
          }
          event = undefined
          data = undefined
          id = undefined
          continue
        }

        const [, field, value = ''] = FIELD.exec(line) ?? []
        if (field === 'data') {
          data = data === undefined ? value : `${data}\n${value}`
        } else if (field === 'event') {
          event = value
        } else if (field === 'id') {
          id = value
        }
      }
    }
  } finally {
    // Not awaited: the cancel of a cloned body can stay pending for as long as the clone is open.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
