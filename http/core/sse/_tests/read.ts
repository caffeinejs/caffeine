import { createParser } from 'eventsource-parser'

export type StreamItem =
  | {
      readonly kind: 'event'
      readonly id: string | undefined
      readonly event: string | undefined
      readonly data: string
    }
  | { readonly kind: 'retry'; readonly value: number }
  | { readonly kind: 'comment'; readonly text: string }

/** A parser that pushes what it reads into `items`. */
function parserInto(items: StreamItem[]): { feed(chunk: string): void } {
  return createParser({
    onEvent: event => items.push({ kind: 'event', id: event.id, event: event.event, data: event.data }),
    onRetry: value => items.push({ kind: 'retry', value }),
    onComment: text => items.push({ kind: 'comment', text }),
  })
}

/** Every item of a whole event stream, in order, as `eventsource-parser` reads it. */
export function parseStream(text: string): StreamItem[] {
  const items: StreamItem[] = []
  parserInto(items).feed(text)
  return items
}

/** The items of a response body, one at a time: `undefined` at its clean end, a rejection when it was cut. */
export function readStream(res: Response): { next(): Promise<StreamItem | undefined>; cancel(): Promise<void> } {
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  const queue: StreamItem[] = []
  const parser = parserInto(queue)
  let ended = reader === undefined

  return {
    async next() {
      while (queue.length === 0 && !ended) {
        const chunk = await reader!.read()
        if (chunk.done) {
          ended = true
          parser.feed(decoder.decode())
        } else {
          parser.feed(decoder.decode(chunk.value, { stream: true }))
        }
      }
      return queue.shift()
    },
    async cancel() {
      await reader?.cancel()
    },
  }
}
