import { createParser } from 'eventsource-parser'

/** One item of an event stream, as `eventsource-parser` reads it. */
export type StreamItem =
  | {
      readonly kind: 'event'
      readonly id: string | undefined
      readonly event: string | undefined
      readonly data: string
    }
  | { readonly kind: 'retry'; readonly value: number }
  | { readonly kind: 'comment'; readonly text: string }

type EventItem = Extract<StreamItem, { kind: 'event' }>

export interface EventStream {
  /** The response head: its status and headers. */
  readonly response: Promise<Response>
  /** The next item: `undefined` at the stream's clean end, a rejection when it was cut. */
  next(): Promise<StreamItem | undefined>
  /** `next()`, skipping comments and retries. */
  nextEvent(): Promise<EventItem | undefined>
  close(): void
}

/** `fetch(url, init)`, its body read as an event stream. `init` is a `RequestInit`: a POST carries its body. */
export function openEventStream(url: string, init?: RequestInit): EventStream {
  const controller = new AbortController()
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const response = fetch(url, { ...init, signal })
  // Read through `response` or `next()`; a failure nobody asked about is not an unhandled rejection.
  response.catch(() => undefined)

  const items: StreamItem[] = []
  const decoder = new TextDecoder()
  const parser = createParser({
    onEvent: event => items.push({ kind: 'event', id: event.id, event: event.event, data: event.data }),
    onRetry: value => items.push({ kind: 'retry', value }),
    onComment: text => items.push({ kind: 'comment', text }),
  })
  let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } | undefined
  let ended = false

  const next = async (): Promise<StreamItem | undefined> => {
    for (;;) {
      const item = items.shift()
      if (item !== undefined) {
        return item
      }

      if (ended) {
        return undefined
      }

      if (reader === undefined) {
        const body = (await response).body
        if (body === null) {
          ended = true
          continue
        }
        reader = body.getReader()
      }

      const { done, value } = await reader.read()
      if (done) {
        parser.feed(decoder.decode())
        ended = true
        continue
      }

      parser.feed(decoder.decode(value, { stream: true }))
    }
  }

  const nextEvent = async (): Promise<EventItem | undefined> => {
    for (;;) {
      const item = await next()
      if (item === undefined || item.kind === 'event') {
        return item
      }
    }
  }

  return {
    response,
    next,
    nextEvent,
    close: () => {
      controller.abort()
      if (reader !== undefined) {
        reader.cancel().catch(() => undefined)
      }
    },
  }
}

/**
 * The events of `url`, reopened whenever the stream ends or is cut, with the id of the last event read as
 * `Last-Event-ID`. For the chat fixture only: ASCII ids, a fixed 10 ms before each reopening, no `retry` field, no
 * id-only block. It ends when `signal` aborts, a wait included, or when a response is not a 200.
 */
export async function* reconnectingEvents(
  url: string,
  init: RequestInit & { signal: AbortSignal },
): AsyncGenerator<EventItem, void, undefined> {
  const { signal } = init
  let last: string | undefined
  while (!signal.aborted) {
    const headers = new Headers(init.headers)
    if (last !== undefined) {
      headers.set('last-event-id', last)
    }

    const stream = openEventStream(url, { ...init, headers })
    try {
      const response = await stream.response
      if (response.status !== 200) {
        return
      }

      for (;;) {
        const event = await stream.nextEvent()
        if (event === undefined) {
          break
        }
        if (event.id !== undefined) {
          last = event.id
        }
        yield event
      }
    } catch {
      // Cut, or refused before it opened: reopened below, unless the signal ended it.
    } finally {
      stream.close()
    }

    await reopenDelay(signal)
  }
}

const REOPEN_DELAY_MS = 10

function reopenDelay(signal: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }

    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, REOPEN_DELAY_MS)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
