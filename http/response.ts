import { type Readable } from 'node:stream'

import type { Container } from '@caffeinejs/di'

import { type IContext } from './context.js'

/**
 * What a handler may answer with. Answer an uploaded `File` with `Attachment(...)`, never as it is: it goes out under
 * the type its client claimed.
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
