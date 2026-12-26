import { type Readable } from 'node:stream'

import type { Container } from '@caffeinejs/di'

import { type IContext } from './context.js'

/**
 * What a handler, a `Responder`, an error handler or `ctx.body(...)` may answer with.
 *
 * Bytes go out as they are: a `Blob` or a `File` streamed with its size as `Content-Length`, an `ArrayBuffer` or a
 * typed array whole, a stream as it produces them. Their `Content-Type` is the route's or the handler's, else a
 * `Blob`'s own, else `application/octet-stream`. A stream that fails before its first chunk is answered as an error;
 * after it, the body is cut. A `Response` goes out as its status, its headers and its body. Any other object, an array
 * among them, is serialized as JSON.
 *
 * An async iterable or a generator is sent one chunk at a time, read as the response is written, as one body: of text,
 * where strings and bytes go out as they are, or of JSON lines, where each chunk is one JSON value written by the
 * route's response schema when it declares one, and bytes in it go out as they are, with no schema and no newline
 * added. A declared type picks the kind, a JSON one for lines; else the first chunk does, naming the `Content-Type` too
 * (`text/plain; charset=utf-8`, `application/octet-stream` or `application/x-ndjson`). `NDJSON(rows)` declares JSON
 * lines. A chunk of another kind in a body of text is refused, and so is a `Response`. A `Blob` sends its bytes, and a
 * stream or another iterable is spliced in as its own chunks. `undefined` and empty chunks send nothing. A failure
 * before the first chunk answers as an error; after it, the body is cut. A `HEAD` releases it: unread when it was given
 * to `ctx.body(...)`, else read to its first chunk. A body that is not sent to its end stops it through its `return()`,
 * at its next `yield`.
 *
 * A `File` from an upload carries the type its client claimed: answer one with `Attachment(...)`, or set its type,
 * rather than return it as it is.
 */
export type ActionResultTypes =
  | void
  | string
  | number
  | boolean
  | null
  | Buffer
  | Blob
  | ArrayBuffer
  | ArrayBufferView<ArrayBuffer>
  | Response
  | Readable
  | ReadableStream
  | AsyncIterable<unknown>
  | Generator<unknown, unknown, unknown>
  | ReadonlyArray<unknown>
  | Readonly<Record<string, unknown>>
  | object
  | Responder

export type ActionResult = ActionResultTypes | PromiseLike<ActionResultTypes>

/** What a {@link Responder} is handed besides the context, on every request, whether a route matched it or not. */
export interface ResponderKit {
  /** The application's container: the services the application and its features bound. */
  readonly container: Pick<Container, 'get' | 'getOptional'>
  /**
   * Aborts when the server begins closing. A responder that holds its answer open ends it then: a close waits for
   * every answer in flight.
   */
  readonly closing: AbortSignal
}

/**
 * An answer built from the request: `respond(ctx, kit)` writes to the response and returns the body, sent as a value a
 * handler returns is. Return it from a handler or a `@Catch` handler; `ctx.body(...)` refuses it.
 */
export abstract class Responder {
  abstract respond(ctx: IContext, kit: ResponderKit): ActionResult
}
