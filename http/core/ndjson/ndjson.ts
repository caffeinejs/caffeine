import type { IContext } from '../../context.js'
import { MediaType } from '../../media.js'
import { Responder, type ActionResult } from '../../response.js'
import { type ChunkSource, discardChunk, dropReporter, isStream, noop, onStreamError } from '../server/answer.js'
import type { Context } from '../server/context.js'

/**
 * Sends `rows` as JSON lines under `application/x-ndjson`. A failure before the first row answers as an error; after
 * it, the body is cut.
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
    // It may fail before it is answered with, while an async handler still runs.
    onStreamError(rows, noop)
  }

  respond(ctx: IContext): ActionResult {
    ctx.header('content-type', MediaType.APPLICATION_NDJSON)
    return isStream(this.rows) ? spliced(this.rows, dropReporter(ctx as unknown as Context)) : this.rows
  }
}

/** A stream as the one chunk of a source, closed when the source is released before it handed the stream over. */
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
