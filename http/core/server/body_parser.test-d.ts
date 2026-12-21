import { token } from '@caffeinejs/di'
import { expectTypeOf } from 'vitest'

import type { WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import type { BodyMode } from '../routing/spec.js'
import { BodyParser, type BodyParserOptions } from './body_parser.js'

declare const app: WebApplication
declare const mode: BodyMode

class BytesParser extends BodyParser {
  parse(_ctx: IContext, _body: Uint8Array): unknown {
    return undefined
  }
}

class StreamParser extends BodyParser<ReadableStream<Uint8Array>> {
  parse(_ctx: IContext, _body: ReadableStream<Uint8Array>): unknown {
    return undefined
  }
}

const bytesFunction = (_ctx: IContext, _body: Uint8Array): unknown => undefined

/** What the parser is handed follows the `body` option: the whole body unless it asks for the stream. */
app.bodyParser('a/b', (_ctx, body) => {
  expectTypeOf(body).toEqualTypeOf<Uint8Array>()
})
app.bodyParser(
  'a/b',
  (_ctx, body) => {
    expectTypeOf(body).toEqualTypeOf<Uint8Array>()
  },
  { body: 'buffer' },
)
app.bodyParser(
  'a/b',
  (_ctx, body) => {
    expectTypeOf(body).toEqualTypeOf<ReadableStream<Uint8Array>>()
  },
  { body: 'stream' },
)
app.bodyParser(
  'a/b',
  (_ctx, body) => {
    expectTypeOf(body).toEqualTypeOf<Uint8Array | ReadableStream<Uint8Array>>()
  },
  { body: mode },
)

// @ts-expect-error A parser that takes bytes cannot be added as a stream parser
app.bodyParser('a/b', bytesFunction, { body: 'stream' })
// @ts-expect-error A class that takes bytes cannot be added as a stream parser
app.bodyParser('a/b', BytesParser, { body: 'stream' })
// @ts-expect-error A class that takes a stream needs the option that says so
app.bodyParser('a/b', StreamParser)
// @ts-expect-error Options given name `body`
app.bodyParser('a/b', (_ctx, _body) => 1, {})
// @ts-expect-error Options given name `body`
const empty: BodyParserOptions<'stream'> = {}
void empty

/** Options that may be missing hand the parser bytes: they say so, or the parser takes no stream. */
declare const maybeStream: BodyParserOptions<'stream'> | undefined
declare const maybeAny: BodyParserOptions | undefined
declare const maybeBuffer: BodyParserOptions<'buffer'> | undefined
// @ts-expect-error A stream parser whose options may be missing
app.bodyParser('a/b', (_ctx, body) => body.getReader(), maybeStream)
// @ts-expect-error A parser of either body whose options may be missing
app.bodyParser('a/b', (_ctx, _body) => 1, maybeAny)
// @ts-expect-error A stream class whose options may be missing
app.bodyParser('a/b', StreamParser, maybeStream)
app.bodyParser(
  'a/b',
  (_ctx, body) => {
    expectTypeOf(body).toEqualTypeOf<Uint8Array>()
  },
  maybeBuffer,
)

app.bodyParser('a/b', StreamParser, { body: 'stream' })
app.bodyParser('a/b', token<BodyParser>('k'))

/** A body mode known only at run time takes a parser of either body, never one of a single kind. */
class EitherParser extends BodyParser<Uint8Array | ReadableStream<Uint8Array>> {
  parse(_ctx: IContext, _body: Uint8Array | ReadableStream<Uint8Array>): unknown {
    return undefined
  }
}

app.bodyParser('a/b', EitherParser, { body: mode })
// @ts-expect-error A class that takes a stream may be handed bytes
app.bodyParser('a/b', StreamParser, { body: mode })
// @ts-expect-error A token bound to a stream parser may be handed bytes
app.bodyParser('a/b', token<BodyParser<ReadableStream<Uint8Array>>>('s'), { body: mode })
