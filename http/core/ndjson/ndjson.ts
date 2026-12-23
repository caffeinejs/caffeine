import type { IContext } from '../../context.js'
import { MediaType } from '../../media.js'
import { Responder, type ActionResult } from '../../response.js'
import { type ChunkSource, discardChunk, dropReporter, isStream, noop, onStreamError } from '../server/answer.js'
import type { Context } from '../server/context.js'

/**
 * Sends `rows` as JSON lines under `application/x-ndjson`, one row per line, read as the response is written.
 *
 * Every row is a line of JSON, a string included, written with the route's response schema when it declares one.
 * Bytes go out as they are, and an empty string or `undefined` sends nothing. A Node or web stream is read as rows.
 * The type stands over the route's. Return it from a handler: a failure before the first row answers as an error,
 * after it the body is cut.
 *
 * @example
 * ```ts
 * .get('/numbers').handler(() =>
 *   NDJSON(
 *     (async function* () {
 *       yield { n: 1 }
 *       yield { n: 2 }
 *     })(),
 *   ),
 * )
 * ```
 */
export function NDJSON(rows: ChunkSource): Responder {
  return new NDJSONResult(rows)
}

class NDJSONResult extends Responder {
  constructor(readonly rows: ChunkSource) {
    super()
    // It may fail before it is answered with, while an async `onAfterHandler` hook runs.
    onStreamError(rows, noop)
  }

  respond(ctx: IContext): ActionResult {
    ctx.header('content-type', MediaType.APPLICATION_NDJSON)
    return isStream(this.rows) ? spliced(this.rows, dropReporter(ctx as unknown as Context)) : this.rows
  }
}

/**
 * A stream as the one chunk of a source: the engine reads a stream handed over as a chunk as its rows. Released before
 * it handed the stream over, it closes the stream, which nothing else would.
 */
function spliced(stream: ChunkSource, failed: (err: unknown) => void): AsyncIterableIterator<unknown> {
  let handed = false
  const source: AsyncIterableIterator<unknown> = {
    [Symbol.asyncIterator]: () => source,
    next: () => {
      if (handed) {
        return Promise.resolve({ done: true, value: undefined })
      }

      handed = true
      return Promise.resolve({ done: false, value: stream })
    },
    return: () => {
      if (!handed) {
        handed = true
        discardChunk(stream, failed)
      }

      return Promise.resolve({ done: true, value: undefined })
    },
  }

  return source
}
