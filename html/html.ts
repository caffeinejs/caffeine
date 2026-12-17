import type { Readable } from 'node:stream'

import { Responder, type ActionResult, type IContext } from '@caffeinejs/http'
import { isThenable } from '@caffeinejs/http/platform'

/**
 * Rendered markup, or a promise of it: what `@kitajs/html` evaluates JSX to, and what a `renderToString` returns.
 * `null` and `undefined` are markup with nothing in it.
 */
export type HTMLNode = string | null | undefined | Promise<string | null | undefined>

/** Markup sent as it is rendered, such as what `renderToStream` from `@kitajs/html/suspense` returns. */
export type HTMLStream = ReadableStream | Readable

/** One response's settings. Content-Type cannot be set here: see {@link HTML}. */
export interface HTMLOptions {
  /** Whether a document starting with `<html>` gains a `<!doctype html>` prefix. Default `true`. */
  doctype?: boolean
}

// What a renderer hands over once awaited.
type Rendered = string | HTMLStream | null | undefined

const DEFAULT_CONTENT_TYPE = 'text/html; charset=utf-8'
const DOCTYPE = '<!doctype html>'

/**
 * Answers with rendered markup.
 *
 * ```tsx
 * @Get('/')
 * index() {
 *   return HTML(<Home name="world" />)
 * }
 * ```
 *
 * `HTML` escapes nothing: the markup goes out as the renderer wrote it. `@kitajs/html` writes an element's children
 * as markup too, so every element that holds a value needs its `safe` attribute.
 *
 * Content-Type is `text/html; charset=utf-8` unless the response already carries one, from the route's `@Produces` or
 * the handler's own `ctx.header('content-type', ...)`.
 *
 * A document whose first element is `<html>` gains a `<!doctype html>` prefix when it has no doctype, unless
 * `options.doctype` is `false`. A component that renders nothing gives `null`, which answers an empty page.
 */
export function HTML(node: HTMLNode, options?: HTMLOptions): HTMLResult
/**
 * Answers with markup sent as it is rendered.
 *
 * The stream goes out as it is: nothing in it is escaped, and it gains no doctype, so a document writes its own.
 * Content-Type is set as it is for markup.
 *
 * A stream that fails before its first chunk is answered by the application's error handlers. One that fails later cuts
 * the body, since the status has already been sent.
 */
export function HTML(stream: HTMLStream | Promise<HTMLStream>): HTMLResult
export function HTML(node: HTMLNode | HTMLStream | Promise<HTMLStream>, options?: HTMLOptions): HTMLResult {
  return new HTMLResult(node, options)
}

function bodyOf(ctx: IContext, rendered: Rendered, doctype: boolean): ActionResult {
  const body = rendered ?? ''

  if (typeof body !== 'string') {
    return chunksOf(ctx, body)
  }

  defaultType(ctx)

  return doctype && lacksDoctype(body) ? DOCTYPE + body : body
}

// `stream` as the one chunk of a source, which the engine reads in place: it answers once it has read the first bytes,
// and closes the stream itself when the client leaves. `return()` is called when the body does not go out whole.
function chunksOf(ctx: IContext, stream: HTMLStream): AsyncIterableIterator<HTMLStream> {
  const declared = ctx.hasHeader('content-type')
  let handed = false

  defaultType(ctx)

  const source: AsyncIterableIterator<HTMLStream> = {
    [Symbol.asyncIterator]: () => source,
    next: async () => {
      if (handed) {
        return { done: true, value: undefined }
      }

      handed = true
      return { done: false, value: stream }
    },
    return: async () => {
      if (!handed) {
        handed = true
        close(stream)
      }

      // Nothing was sent, so an error handler answers: its answer is not this page, and must not inherit its type.
      if (!declared && !ctx.sent) {
        ctx.removeHeader('content-type')
      }

      return { done: true, value: undefined }
    },
  }

  return source
}

function close(stream: HTMLStream): void {
  if ('destroy' in stream) {
    stream.destroy()
  } else {
    // A stream being dropped has no one left to answer for it.
    stream.cancel().catch(() => undefined)
  }
}

// Leaves the content type `@Produces`, which runs before the handler, or the handler itself already set.
function defaultType(ctx: IContext): void {
  if (!ctx.hasHeader('content-type')) {
    ctx.header('content-type', DEFAULT_CONTENT_TYPE)
  }
}

// Whether `markup` is a document with no doctype: `<html>` comes first, past white space and comments. A loop, since
// one regular expression repeating a comment group backtracks exponentially.
function lacksDoctype(markup: string): boolean {
  let rest = markup.trimStart()

  while (rest.startsWith('<!--')) {
    const end = rest.indexOf('-->', 2)

    if (end === -1) {
      return false
    }

    rest = rest.slice(end + 3).trimStart()
  }

  return /^<html[\s>]/i.test(rest)
}

/**
 * Markup returned from a handler, an error handler or a hook. The engine detects it and answers
 * with the rendered document under `text/html`.
 *
 * Not constructed directly — use {@link HTML}.
 */
class HTMLResult extends Responder {
  constructor(
    readonly node: Rendered | PromiseLike<Rendered>,
    readonly options?: HTMLOptions,
  ) {
    super()

    // A page returned after its route timed out is dropped with nothing waiting on it, and a rejection nothing handles
    // ends the process. `respond()` waits on the promise itself, so a page that is sent still fails as it did.
    if (isThenable<Rendered>(node)) {
      node.then(undefined, () => undefined)
    }
  }

  respond(ctx: IContext): ActionResult {
    const doctype = this.options?.doctype ?? true

    if (!isThenable<Rendered>(this.node)) {
      return bodyOf(ctx, this.node, doctype)
    }

    // A page can settle while its route's timeout is being answered, on the same response: the engine drops the page,
    // and a content type it set would land on that answer. One that answers the timeout itself starts expired.
    const expired = ctx.expired

    return this.node.then(rendered => (ctx.expired && !expired ? rendered : bodyOf(ctx, rendered, doctype)))
  }
}
