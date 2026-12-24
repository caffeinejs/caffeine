import { finished, PassThrough, Readable } from 'node:stream'
import { types } from 'node:util'
import * as zlib from 'node:zlib'

import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { MediaType } from '../../media.js'
import { Responder } from '../../response.js'
import type { VaryReply } from '../../vary.js'
import { ErrCaffeineWebApplication } from '../error/common.js'
import { withCharset } from '../error/encode.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { isThenable, type SendPayload, type ValueEntry } from '../lifecycle/lifecycle.js'
import type { IRoute } from '../routing/route.js'
import { checkRouteResponse } from '../routing/spec.js'
import type { CompiledSerializer, SchemaCompiler } from '../validation/validation.js'
import type { Context } from './context.js'

/** The server's `ResponderKit`, on `Context`: what `answer()` hands a `Responder`. */
export const kResponderKit = Symbol('caffeine.http.responder.kit')

/**
 * On `Context`: answers with what `answer()` resolved, which is neither a thenable nor a `Responder`, as `ctx.body`
 * does without testing that again.
 */
export const kAnswer = Symbol('caffeine.http.answer')

/**
 * On `Context`: why the client left, `undefined` while it has not. Readers share one active watch of the platform; asking
 * once the request is over may open one again. Only the client leaving counts, never a timeout or a server close.
 */
export const kClientLeft = Symbol('caffeine.http.client.left')

/**
 * On `Context`: calls a listener once when the client leaves or a server close cuts the request, at once if either
 * happened. A listener still waiting keeps the client watched after the request is over. Returns what removes it.
 */
export const kOnClientLeave = Symbol('caffeine.http.client.on-leave')

/** On `Context`, once it is answered with a chunked body: that body, asked what a stream it reads has failed with. */
export const kChunkBody = Symbol('caffeine.http.answer.chunk-body')

/** On `Context`, while a timed route's error is answered: the time left for the first chunk of a generator it answers with. */
export const kStartBudget = Symbol('caffeine.http.answer.start-budget')

/**
 * On `Context`: a server close cut the request before it was answered: what waits for its client to leave is called
 * now, and what is added later at once.
 */
export const kAbandon = Symbol('caffeine.http.client.abandon')

/**
 * On `Context`: the request is over, so its client no longer aborts `ctx.signal`; the listeners still waiting keep
 * theirs.
 */
export const kUnlinkClient = Symbol('caffeine.http.client.unlink')

// RFC 9110 §7.6.1: fields that describe one connection, never forwarded. A Node server writes its own, and HTTP/2
// refuses `connection` outright.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
])

// The codings `fetch` decodes, leaving `Content-Encoding` and the encoded `Content-Length` on the body it decoded:
// `zstd` only where `fetch` and zlib both decode it: Bun's `fetch` does, the bundled undici from 7.11 (Node 24, not
// Node 22).
const DECODED_BY_FETCH = new Set(['gzip', 'x-gzip', 'deflate', 'br', ...(fetchDecodesZstd() ? ['zstd'] : [])])

/** The headers that describe an answer's body, which an answer put in its place must not carry over. */
export const REPRESENTATION_HEADERS: readonly string[] = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
  'content-range',
  'content-disposition',
  'etag',
  'last-modified',
  'content-digest',
  'repr-digest',
  'content-md5',
]

/** What answer shaping writes to: the engine's Context. `header` replaces a value, except `set-cookie`, which gains one. */
export interface AnswerTarget extends VaryReply {
  status(code: number): unknown
  hasHeader(name: string): boolean
}

/** A `Response` whose body was read cannot be sent: there is nothing left to send. */
export class ErrResponseBodyConsumed extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot send a Response whose body was already read')
        .solutions('Return a new Response, or clone() it before reading its body')
        .reference('@caffeinejs/http', ErrResponseBodyConsumed)
        .build(),
      'ERR_RESPONSE_BODY_CONSUMED',
    )
    this.name = 'ErrResponseBodyConsumed'
  }
}

/**
 * What a server sends for an answer, before it serializes — a handler's, a `Responder`'s, a catch handler's,
 * `ctx.body(...)`'s, an `ErrHTTP`'s body: the same answer, in a shape that goes out as the bytes it holds, with
 * the headers the answer carries written to the reply. `undefined` when the answer has no body.
 *
 * A stream, a typed array and a string go out as they are; anything else goes out as JSON, under a JSON type only.
 * A `Blob`, a `File` and an `ArrayBuffer` would go out as `{}`, so an `ArrayBuffer` goes out as a view of its bytes
 * and a `Blob` as it is, never read into memory, since one can be a file on disk. A stream is labelled
 * `application/octet-stream`, as a typed array is, unless the route or the handler named a type. A `Response` is
 * taken apart here rather than handed on: its status and headers reach the reply before the `onSend` hooks run, so
 * they see what goes out, and a HEAD route, which cannot measure a `Response`, gets a body it can drop. An async
 * iterable or a generator is sent chunk by chunk.
 */
export function payloadOf(reply: AnswerTarget, value: unknown, keepStatus = false): unknown {
  if (typeof value !== 'object' || value === null) {
    return value
  }

  // A view of bytes goes out as it is; shapeAnswer takes a plain object or an array before this.
  if (ArrayBuffer.isView(value)) {
    return value
  }

  // The global Blob, and File with it: `node:buffer` exports the same classes.
  if (value instanceof Blob) {
    defaultType(reply, value.type || MediaType.APPLICATION_OCTET_STREAM)
    reply.header('content-length', String(value.size))
    return value
  }

  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value)
  }

  if (isStream(value)) {
    defaultType(reply, MediaType.APPLICATION_OCTET_STREAM)
    return value
  }

  if (isResponse(value)) {
    return unwrap(reply, value as Response, keepStatus)
  }

  if (value instanceof ChunkBody) {
    defaultType(reply, value.type ?? MediaType.APPLICATION_OCTET_STREAM)
    return value
  }

  if (isChunkSource(value)) {
    const declared = reply.hasHeader('content-type')
    defaultType(reply, MediaType.APPLICATION_OCTET_STREAM)
    return ChunkBody.of(value, declared)
  }

  return value
}

// A plain object or an array: JSON, with no class to tell apart. One with Symbol.asyncIterator is a chunk source.
function isPlainJSON(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return (
    prototype === Array.prototype ||
    ((prototype === Object.prototype || prototype === null) && !(Symbol.asyncIterator in value))
  )
}

/** Takes a `Response` apart onto `target` and returns its body, or `undefined` for none. Private: `payloadOf` is its only caller. */
function unwrap(target: AnswerTarget, response: Response, keepStatus: boolean): ReadableStream<Uint8Array> | undefined {
  // Refused before the reply is touched, so whatever answers instead does not inherit half of this one.
  if (response.bodyUsed) {
    throw new ErrResponseBodyConsumed()
  }

  // A Response given as an error's body is the body: the status is the error's.
  if (!keepStatus) {
    target.status(response.status)
  }

  const headers = response.headers
  const describesConnection = connectionFields(headers)
  // A body `fetch` decoded: its coding and its encoded length describe bytes this body no longer holds. Only `fetch`
  // gives a Response a URL: one built by hand has none.
  const decoded = response.url !== '' && decodedByFetch(headers.get('content-encoding'))

  // A plain copy otherwise: `set-cookie` is appended, every other header replaced.
  for (const [name, value] of headers) {
    if (describesConnection(name) || (decoded && (name === 'content-encoding' || name === 'content-length'))) {
      continue
    }

    target.header(name, value)
  }

  if (response.body === null) {
    return undefined
  }

  defaultType(target, MediaType.APPLICATION_OCTET_STREAM)

  return response.body
}

/** Whether `name`, lower-case, is a field RFC 9110 §7.6.1 says describes one connection. */
export function isHopByHop(name: string): boolean {
  return HOP_BY_HOP.has(name)
}

/**
 * Whether a field of `headers` describes the one connection it came over, and so is never forwarded: a field RFC 9110
 * §7.6.1 names, or one the `Connection` field lists.
 */
export function connectionFields(headers: Pick<Headers, 'get'>): (name: string) => boolean {
  const connection = headers.get('connection')
  const named = connection === null ? undefined : new Set(connection.split(',').map(name => name.trim().toLowerCase()))

  return name => HOP_BY_HOP.has(name) || named?.has(name) === true
}

/** Whether every coding `contentEncoding` lists is one `fetch` decoded: it decodes all of them or none. */
function decodedByFetch(contentEncoding: string | null): boolean {
  if (contentEncoding === null) {
    return false
  }

  const codings = contentEncoding.split(',').map(coding => coding.trim().toLowerCase())

  return codings.every(coding => DECODED_BY_FETCH.has(coding))
}

function fetchDecodesZstd(): boolean {
  if (globalThis.process?.versions?.bun !== undefined) {
    return typeof zlib.createZstdDecompress === 'function'
  }

  const [major = 0, minor = 0] = (globalThis.process?.versions?.undici ?? '').split('.').map(Number)

  return typeof zlib.createZstdDecompress === 'function' && (major > 7 || (major === 7 && minor >= 11))
}

/** Writes `type` unless the route, the handler or the answer already gave the target one. */
function defaultType(target: AnswerTarget, type: string): void {
  if (!target.hasHeader('content-type')) {
    target.header('content-type', type)
  }
}

/** A Node stream or a web stream: what is piped rather than serialized. */
export function isStream(value: object): boolean {
  return typeof (value as { pipe?: unknown }).pipe === 'function' || isWebStream(value)
}

function isWebStream(value: object): boolean {
  return typeof (value as { getReader?: unknown }).getReader === 'function'
}

/** Told apart by its brand, so a `Response` from another realm is one too. */
function isResponse(value: object): boolean {
  return Object.prototype.toString.call(value) === '[object Response]'
}

function isJSONType(type: string): boolean {
  return mediaTypeEssence(type).includes('json')
}

type Bytes = ArrayBufferView | ArrayBuffer | SharedArrayBuffer

/** Checked by internal slot, so a buffer from another realm, which `instanceof` misses, is bytes too, whatever its tag. */
export function isBytes(chunk: unknown): chunk is Bytes {
  return ArrayBuffer.isView(chunk) || types.isAnyArrayBuffer(chunk)
}

function toBytes(chunk: Bytes): Uint8Array {
  return ArrayBuffer.isView(chunk)
    ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    : new Uint8Array(chunk as ArrayBufferLike)
}

/** What a server cannot send under the content type the answer carries. Answers as a 500. */
export class ErrInvalidPayloadType extends ErrCaffeineWebApplication {
  constructor(message: string) {
    super(message, 'ERR_INVALID_PAYLOAD_TYPE')
    this.name = 'ErrInvalidPayloadType'
  }
}

const ENCODER = new TextEncoder()

/** What is sent chunk by chunk: an async iterable or a generator. */
export type ChunkSource = AsyncIterable<unknown> | Generator<unknown, unknown, unknown>
type ChunkIterator = AsyncIterator<unknown> | Iterator<unknown>
const TEXT = 'text/plain; charset=utf-8'
const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }
export const noop = (): void => undefined
/** The serializer for a status and the answer's media type, `'application/json'` by default. */
export type SerializerLookup = (status: number, type?: string) => CompiledSerializer | undefined

/** The serializer lookup of a route that declares no response schema, and of a request no route matched. */
export const NO_SERIALIZER: SerializerLookup = () => undefined

/** A response entry: a bare schema's serializer, a response object without content, or one with media types. */
type SerializerEntry =
  | CompiledSerializer
  | { readonly key: string; readonly unchecked: true }
  | {
      readonly key: string
      readonly types: ReadonlyMap<string, CompiledSerializer | undefined>
      readonly schemas: boolean
    }

/**
 * The serializer each answer of `route` is written with, by status and media type: the exact status, then its class
 * (`2xx`, in any case), then `default`; in a response object, the answer's media type without parameters, then `*\/*`.
 * `undefined` when none applies. The lookup throws `ErrInvalidPayloadType` for a media type a response object does
 * not list, when its content declares a schema.
 *
 * @param context - The route in failures, e.g. `POST /pets`.
 * @throws ErrConfiguration for a response schema `compiler` cannot compile, or a malformed response object.
 */
export function compileSerializers(
  route: Pick<IRoute<Context>, 'schema'>,
  context: string,
  compiler: SchemaCompiler,
): SerializerLookup {
  const response = route.schema?.response
  if (response === undefined || Object.keys(response).length === 0) {
    return NO_SERIALIZER
  }

  const entries = new Map<string, SerializerEntry>()
  for (const [key, entry] of Object.entries(response)) {
    const status = key.toLowerCase()
    if (!checkRouteResponse(entry, `${context} response ${key}`)) {
      entries.set(status, compiler.serializer({ schema: entry, context: `${context} response ${status}` }))
    } else if (entry.content === undefined) {
      entries.set(status, { key, unchecked: true })
    } else {
      const types = new Map<string, CompiledSerializer | undefined>()
      for (const [type, media] of Object.entries(entry.content)) {
        const essence = mediaTypeEssence(type)
        types.set(
          essence,
          media.schema === undefined
            ? undefined
            : compiler.serializer({ schema: media.schema, context: `${context} response ${status} ${essence}` }),
        )
      }

      entries.set(status, {
        key,
        types,
        schemas: Object.values(entry.content).some(media => media.schema !== undefined),
      })
    }
  }

  return (status, type = 'application/json') => {
    const entry = entries.get(String(status)) ?? entries.get(`${Math.floor(status / 100)}xx`) ?? entries.get('default')
    if (entry === undefined) {
      return undefined
    }

    if (typeof entry === 'function') {
      return entry
    }

    if ('unchecked' in entry) {
      return undefined
    }

    const essence = mediaTypeEssence(type)
    if (entry.types.has(essence)) {
      return entry.types.get(essence)
    }

    if (entry.types.has('*/*')) {
      return entry.types.get('*/*')
    }

    if (entry.schemas) {
      throw new ErrInvalidPayloadType(
        errMessage(
          `Cannot send the ${status} answer as "${type}": the route's response for ${entry.key} does not list it`,
        )
          .solutions(`Add "${essence}" or "*/*" to the response's content`, 'Answer with a type the response lists')
          .reference('@caffeinejs/http', ErrInvalidPayloadType)
          .build(),
      )
    }

    return undefined
  }
}

/**
 * What `value` goes out as on the engine, with the headers it carries written to `ctx`: {@link payloadOf}, then text,
 * bytes and a stream as they are, and JSON written by the route's serializer for `status`. `null` for no body.
 *
 * @throws ErrInvalidPayloadType for a value that is not text, bytes or a stream under a type that is not JSON.
 * @throws ErrResponseBodyConsumed for a `Response` whose body was read.
 */
export function shapeAnswer(
  ctx: Context,
  value: unknown,
  keepStatus: boolean,
  status: number,
): SendPayload | HeldStream {
  if (typeof value === 'object' && value !== null && isPlainJSON(value)) {
    const type = ctx.getHeader('content-type')
    return serializeJSON(ctx, value, status, type, type === undefined || isJSONType(type))
  }

  const payload = payloadOf(ctx, value, keepStatus)
  return payload instanceof ChunkBody ? payload.stream(ctx, status) : serialize(ctx, payload, status)
}

/**
 * Answers `ctx` with what a handler or a catch handler returned, unless `ctx` was answered already, or, for the
 * handler's result (`firstPass`), its first pass is over. A `Responder` is unwrapped once; a thenable is waited on.
 */
export function answer(ctx: Context, result: unknown, unwrapped = false, firstPass = false): void | Promise<void> {
  // Waited on even once `ctx` has answered, so a handler that answered and then failed is seen failing.
  if (isThenable(result)) {
    return Promise.resolve(result).then(settled => answer(ctx, settled, unwrapped, firstPass))
  }

  // A late result of a first pass that is over: the timeout's or the error handlers' answer stands, and nobody reads
  // this one, so a stream it holds is let go.
  if (firstPass && ctx.expired) {
    discardChunk(result, dropReporter(ctx))
    return
  }

  if (ctx.sent) {
    // Not closed: it may be the stream being sent.
    onStreamError(result, noop)
    return
  }

  if (result instanceof Responder) {
    // One that `respond()` returned is never unwrapped again, nor read as rows: `ctx.body` refuses it.
    if (unwrapped) {
      ctx.body(result)
      return
    }
    return answer(ctx, result.respond(ctx, ctx[kResponderKit]), true, firstPass)
  }

  if (isChunkSource(result)) {
    return primeChunks(ctx, result)
  }

  ctx[kAnswer](result)
}

/**
 * Hands `value` through the `onAfterHandler` entries in order, sync-first, and returns what they leave of it: a
 * promise only when an entry answers with one. An entry answering with `undefined`, or with `ctx`, keeps the
 * value. None runs once the request is answered, or its first pass is over.
 *
 * A throw or a rejection is left to the caller, once the value that entry was handed is let go: a stream or a
 * source it holds would otherwise stay open. A request the entry answered keeps the value, which may be its answer,
 * unless its first pass is over.
 *
 * `from` and `heard`, the value whose failures are heard already, are for its own calls, after an entry waited on.
 */
export function runAfterHandler(
  ctx: Context,
  entries: readonly ValueEntry<Context>[],
  value: unknown,
  from = 0,
  heard?: unknown,
): unknown {
  let current = value

  for (let i = from; i < entries.length; i++) {
    if (ctx.sent || ctx.expired) {
      break
    }

    // It may fail while the hook runs, or after it, once the hook has answered in its place.
    if (current !== heard) {
      heard = current
      onStreamError(current, noop)
    }

    let result: unknown
    try {
      result = entries[i](ctx, current)
    } catch (err) {
      letGo(ctx, current)
      throw err
    }

    if (isThenable(result)) {
      const before = current
      return Promise.resolve(result).then(
        settled => runAfterHandler(ctx, entries, valueAfter(ctx, before, settled), i + 1, before),
        (err: unknown) => {
          letGo(ctx, before)
          throw err
        },
      )
    }

    current = valueAfter(ctx, current, result)
  }

  return current
}

// The context is what its chained methods return, never a value to answer with.
function valueAfter(ctx: Context, current: unknown, result: unknown): unknown {
  return result === undefined || result === ctx ? current : result
}

// An answered request may be answering with this very value, but for one whose first pass is over: the timeout's
// answer stands there, and nobody reads this one.
function letGo(ctx: Context, value: unknown): void {
  if (ctx.expired || !ctx.sent) {
    discardChunk(value, dropReporter(ctx))
  }
}

/**
 * A Node stream or a `Blob` answer kept as the handler returned it, so the platform sends it as it is: a `Blob` on any
 * platform, a Node stream on one that pipes them. What reads the payload through the context, an `onSend` hook among
 * them, gets it as web bytes instead.
 */
export class HeldStream {
  #bytes?: ReadableStream<Uint8Array>
  #read = false
  #failure: Error | undefined
  /** What the handler returned: {@link source} itself, unless that reads it. Its failures are heard here. */
  readonly #origin: object
  /** Lets go of a source held back since {@link onStarted}. */
  #letFlow = noop
  /** What is sent. */
  readonly source: object

  constructor(origin: object) {
    this.#origin = origin
    this.source = origin instanceof Blob || origin instanceof Readable ? origin : readableOf(origin)
    onStreamError(origin, err => {
      this.#failure ??= err
    })
  }

  /** What the source failed with, if it did. `errored` tells of a failure from before it was held. */
  get failure(): Error | undefined {
    return this.#failure ?? (this.#origin as { errored?: Error | null }).errored ?? undefined
  }

  /** Calls `fn` with what the source failed with, or fails with later. */
  onFailure(fn: (err: Error) => void): void {
    if (this.failure === undefined) {
      onStreamError(this.#origin, fn)
    } else {
      fn(this.failure)
    }
  }

  /**
   * Calls `started` once the source has a chunk to read or has ended, reading nothing of it, or `failed` with what it
   * failed with before that, a close with no error included. Returns what stops listening.
   */
  onStarted(started: () => void, failed: (err: Error) => void): () => void {
    const source = this.source as Readable
    const ready = (): void => {
      // Off at once, so that the source is left as it was found. One that also has a `data` listener would then flow to
      // that listener alone: held back until something here takes it.
      if (source.listenerCount('data') === 0) {
        source.off('readable', ready)
      }
      started()
    }
    this.#letFlow = () => void source.off('readable', ready)
    source.on('readable', ready)
    return finished(source, { writable: false }, err => (err ? failed(err) : started()))
  }

  /** The source, for a caller that reads it at once: held back until now, it flows again on a later tick. */
  take(): object {
    this.#letFlow()
    return this.source
  }

  /**
   * The stream as web bytes, built once. Nothing is read from the source until something reads them, so a hook handed
   * them that leaves them alone leaves the platform free to pipe the source as it is.
   */
  bytes(ctx: Context): ReadableStream<Uint8Array> {
    if (this.#bytes === undefined) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      const open = (): ReadableStreamDefaultReader<Uint8Array> => {
        this.#read = true
        return (reader ??= asBytes(ctx, this.take()).getReader())
      }

      this.#bytes = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const next = await open().read()
            if (next.done) {
              controller.close()
            } else {
              controller.enqueue(next.value)
            }
          },
          cancel: reason => open().cancel(reason),
        },
        // Pulled only when read: what makes `untouched` hold for bytes nobody read.
        { highWaterMark: 0 },
      )
    }

    return this.#bytes
  }

  /** Whether `payload` is this stream's {@link bytes} and nothing has read, locked or cancelled them. */
  untouched(payload: unknown): boolean {
    const bytes = this.#bytes
    return bytes !== undefined && payload === bytes && !this.#read && !bytes.locked
  }
}

// What goes out for what `payloadOf` hands it.
function serialize(ctx: Context, payload: unknown, status: number): SendPayload | HeldStream {
  if (payload === undefined) {
    return null
  }

  const type = ctx.getHeader('content-type')
  const json = type === undefined || isJSONType(type)

  if (typeof payload === 'string') {
    if (type === undefined) {
      ctx.header('content-type', 'text/plain; charset=utf-8')
    } else if (json) {
      ctx.header('content-type', withCharset(type))
    }

    return payload
  }

  if (ArrayBuffer.isView(payload)) {
    defaultType(ctx, MediaType.APPLICATION_OCTET_STREAM)
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
  }

  if (payload instanceof Blob) {
    return new HeldStream(payload)
  }

  if (typeof payload === 'object' && payload !== null && isStream(payload)) {
    return isWebStream(payload) ? asBytes(ctx, payload) : new HeldStream(payload)
  }

  // An empty body under a type that is not JSON stays empty.
  if (payload === null && !json) {
    return null
  }

  return serializeJSON(ctx, payload, status, type, json)
}

// JSON, under the route's serializer for `status`; refused under a type that is not JSON.
function serializeJSON(
  ctx: Context,
  payload: unknown,
  status: number,
  type: string | undefined,
  json: boolean,
): SendPayload {
  if (!json) {
    throw new ErrInvalidPayloadType(
      errMessage(
        `Cannot send ${typeof payload} as "${type}": only text, bytes or a stream go out under a type that is not JSON`,
      )
        .solutions('Return a string or bytes, or set a JSON content type')
        .reference('@caffeinejs/http', ErrInvalidPayloadType)
        .build(),
    )
  }

  const write = ctx.serializerFor(status, type ?? 'application/json')
  ctx.header('content-type', type === undefined ? 'application/json; charset=utf-8' : withCharset(type))

  return write === undefined ? JSON.stringify(payload) : write(payload)
}

/**
 * A Node or web stream, or a `Blob`, as a stream of bytes. A `Response` reads only `Uint8Array` chunks, and
 * `Readable.from(['a'])` yields strings, which go out encoded as UTF-8.
 */
export function asBytes(ctx: Context, stream: object): ReadableStream<Uint8Array> {
  const source = webStreamOf(stream)
  const bytes = new TransformStream<unknown, Uint8Array>({
    transform(chunk, controller) {
      if (typeof chunk === 'string') {
        controller.enqueue(ENCODER.encode(chunk))
      } else if (chunk instanceof Uint8Array) {
        controller.enqueue(chunk)
      } else {
        const err = new ErrInvalidPayloadType(
          errMessage(`Cannot send a stream chunk of type ${typeof chunk}: a stream sends text or bytes`)
            .solutions('Enqueue strings or Uint8Array chunks')
            .reference('@caffeinejs/http', ErrInvalidPayloadType)
            .build(),
        )
        // The head may have left already: the log then is all that tells why the body was cut.
        ctx.logger.error({ reqId: ctx.req.id, err }, 'Cannot finish the response body: a chunk was refused')
        controller.error(err)
      }
    },
  })

  // `pipeThrough` throws on a stream something else reads, where `pipeTo` only rejects.
  if (source.locked) {
    return source.pipeThrough(bytes)
  }

  // `pipeThrough` would hide a cancel that failed. The pipe rejects with that failure, or else with what ended it, which
  // `writable` keeps.
  const failed = dropReporter(ctx)
  source.pipeTo(bytes.writable).catch((err: unknown) =>
    bytes.writable.getWriter().closed.catch((ended: unknown) => {
      if (err !== ended) {
        failed(err)
      }
    }),
  )
  return bytes.readable
}

/**
 * A stream that is no `Readable` of this Node, one of the old kind with `pipe` and `data` events or another library's, as
 * one. Read from now on, so that no chunk is lost to another listener, and through its own `pipe()`, which is what starts
 * some of them. Destroying it before the stream is over releases the stream.
 */
function readableOf(stream: object): Readable {
  const source = stream as NodeJS.ReadableStream & { destroy?: () => void; close?: () => void; destroyed?: boolean }
  if (typeof source.on !== 'function') {
    // No events to hear: read through its iterator.
    return Readable.from(source).on('error', noop)
  }

  let over = false
  const reader = new PassThrough({
    objectMode: true,
    destroy(err, done) {
      if (!over) {
        over = true
        if (typeof source.destroy === 'function') {
          source.destroy()
        } else {
          source.close?.()
        }
      }
      done(err)
    },
  })
  // Its failures are the stream's own, heard there too.
  reader.on('error', noop)
  source.on('error', err => reader.destroy(err))
  source.on('end', () => {
    over = true
  })
  source.on('close', () => {
    if (!over) {
      over = true
      reader.destroy()
    }
  })
  if (source.destroyed === true) {
    // Its `close` went by already.
    over = true
    reader.destroy()
  } else {
    source.pipe(reader)
  }
  return reader
}

// `stream` as a web stream. A Node stream goes through `Readable.toWeb`, whose cancel destroys it: `ReadableStream.from`
// would leave one nothing has read yet open, with what is behind it, a file or a socket.
function webStreamOf(stream: object): ReadableStream<unknown> {
  if (isWebStream(stream)) {
    return stream as ReadableStream<unknown>
  }
  if (stream instanceof Blob) {
    return stream.stream() as ReadableStream<unknown>
  }
  const source = stream as Readable
  // Read with an encoding, its chunks are text, which the byte count `toWeb` queues by cannot measure: that throws where
  // nothing catches it. Counted by the chunk instead.
  const text = source.readableEncoding !== null && !source.readableObjectMode
  return Readable.toWeb(source, text ? { strategy: { highWaterMark: 1 } } : undefined) as ReadableStream<unknown>
}

function isChunkSource(value: unknown): value is ChunkSource {
  // An array is JSON, whatever else it is.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }

  const candidate = value as { [Symbol.asyncIterator]?: unknown; next?: unknown }

  return (
    (typeof candidate[Symbol.asyncIterator] === 'function' && !isStream(value)) ||
    (typeof candidate.next === 'function' && Object.prototype.toString.call(value) === '[object Generator]')
  )
}

function openChunks(source: ChunkSource): ChunkIterator {
  return Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source
}

/** A source that is its own iterator, a generator or a cursor: open already, so released even when nothing read it. */
function ownIterator(source: ChunkSource | undefined): ChunkIterator | undefined {
  return typeof (source as Partial<ChunkIterator> | undefined)?.next === 'function'
    ? (source as ChunkIterator)
    : undefined
}

export async function releaseChunks(iterator: ChunkIterator, reason?: unknown): Promise<void> {
  try {
    await iterator.return?.(reason)
  } catch {
    // A source being dropped has no one left to answer for it.
  }
}

function invalidChunk(chunk: unknown, reason: string, bySchema: boolean): ErrInvalidPayloadType {
  return new ErrInvalidPayloadType(
    errMessage(`Cannot send a chunk of type ${typeof chunk} as a line of JSON: ${reason}`)
      .solutions(
        ...(bySchema ? ["Yield a value the route's response schema describes for this status"] : []),
        'Yield a string, bytes or a value JSON.stringify accepts',
      )
      .reference('@caffeinejs/http', ErrInvalidPayloadType)
      .build(),
  )
}

function kindMismatch(chunk: unknown, type: string): ErrInvalidPayloadType {
  return new ErrInvalidPayloadType(
    errMessage(
      `Cannot send a chunk of type ${typeof chunk} under "${type}": a body of text takes strings and bytes only`,
    )
      .solutions(
        String.raw`Yield strings or bytes only, such as JSON.stringify(row) + "\n"`,
        'Return NDJSON(rows) from the handler to send the rows as JSON lines',
        "Declare a JSON lines type with .produces('application/x-ndjson') and yield rows",
      )
      .reference('@caffeinejs/http', ErrInvalidPayloadType)
      .build(),
  )
}

function responseChunk(): ErrInvalidPayloadType {
  return new ErrInvalidPayloadType(
    errMessage('Cannot send a Response as a chunk: a Response is a whole answer, not part of one')
      .solutions('Yield its body instead: yield response.body', 'Return the Response from the handler to send it whole')
      .reference('@caffeinejs/http', ErrInvalidPayloadType)
      .build(),
  )
}

/** A source the cursor reads, and how it lets go of it where `return()` on its iterator would not. */
export interface OpenSource {
  readonly iterator: ChunkIterator
  readonly close?: (reason?: unknown) => void
  /** What the Node stream it reads has failed with, before a read meets it. */
  readonly failure?: () => Error | undefined
}

/**
 * The source a chunk opens in place, as `yield*` would; `undefined` for a chunk that is a value. `failed` hears of a web
 * stream that could not be cancelled.
 */
export function openNested(value: unknown, failed: (err: unknown) => void): OpenSource | undefined {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) {
    return undefined
  }

  if (isResponse(value)) {
    // Refused whole: its body would stay open with nothing to read it.
    cancelStream((value as Response).body, failed)

    throw responseChunk()
  }

  if (value instanceof Blob) {
    return readerOf(value.stream(), failed)
  }

  if (typeof (value as { pipe?: unknown }).pipe === 'function') {
    // Heard, not read from `errored`, which the streams of some libraries do not have.
    let heard: Error | undefined
    onStreamError(value, err => {
      heard ??= err
    })
    const failure = (): Error | undefined => heard
    const stream = Symbol.asyncIterator in value ? (value as Readable) : readableOf(value)

    // `return()` on a stream's iterator waits for the read it has pending: destroyed instead, which ends that read.
    return { iterator: openChunks(stream), failure, close: () => stream.destroy?.() }
  }

  if (isWebStream(value)) {
    return readerOf(value as ReadableStream<unknown>, failed)
  }

  if (isChunkSource(value)) {
    return { iterator: openChunks(value) }
  }

  return undefined
}

/**
 * A web stream read through its own reader: cancelling it settles the read it has pending and releases the source. The
 * lock is given back once the stream ends or is cancelled.
 */
function readerOf(stream: ReadableStream<unknown>, failed: (err: unknown) => void): OpenSource {
  const reader = stream.getReader()
  let cancelling: Promise<void> | undefined
  // One cancel serves `close` and `return`: the lock is given back once the stream's own cancel settles.
  const cancel = (reason: unknown): Promise<void> =>
    (cancelling ??= reader.cancel(reason).finally(() => reader.releaseLock()))
  return {
    iterator: {
      next: () =>
        reader.read().then(step => {
          if (step.done && cancelling === undefined) {
            reader.releaseLock()
          }
          return step
        }),
      return: reason => cancel(reason).then(() => DONE),
    },
    // A stream that failed rejects with its own failure, which is what closes it: known already.
    close: reason =>
      void cancel(reason).catch((err: unknown) => {
        if (err !== reason) {
          failed(err)
        }
      }),
  }
}

/**
 * Hears the failures of `value` when it is a Node stream. One nobody listens to ends the process, and a file that cannot
 * open fails after it was destroyed.
 */
export function onStreamError(value: unknown, fn: (err: Error) => void): void {
  const stream = value as
    | { pipe?: unknown; on?: (event: 'error', fn: (err: Error) => void) => unknown }
    | null
    | undefined
  if (typeof stream?.pipe === 'function' && typeof stream.on === 'function') {
    stream.on('error', fn)
  }
}

/** Logs, for the request of `ctx`, that a web stream nobody reads any more could not be cancelled. */
export function dropReporter(ctx: Context): (err: unknown) => void {
  return err => {
    try {
      ctx.logger.error({ reqId: ctx.req.id, err }, 'Cannot cancel the stream of an answer')
    } catch {
      // A logger that throws loses the line: nobody waits for the cancel.
    }
  }
}

// One something else reads is that reader's to cancel.
function cancelStream(stream: ReadableStream | null, failed: (err: unknown) => void): void {
  if (stream !== null && !stream.locked) {
    void stream.cancel().catch(failed)
  }
}

/**
 * Lets go of a chunk or an answer nobody will read: a stream or a source it holds would otherwise stay open. `failed`
 * hears of a web stream that could not be cancelled.
 */
export function discardChunk(value: unknown, failed: (err: unknown) => void): void {
  if (typeof value !== 'object' || value === null) {
    return
  }

  if (isResponse(value)) {
    cancelStream((value as Response).body, failed)
    return
  }

  // Only a stream is closed, and directly: its own iterator, never started, would close nothing on `return()`. Another
  // object is a row, whose methods are not this body's to call.
  if (isStream(value)) {
    if (typeof (value as { pipe?: unknown }).pipe === 'function') {
      onStreamError(value, noop)
      ;(value as { destroy?: () => void }).destroy?.()
    } else {
      cancelStream(value as ReadableStream, failed)
    }

    return
  }

  const own = isChunkSource(value) ? ownIterator(value) : undefined
  if (own !== undefined) {
    void releaseChunks(own)
  }
}

type BodyKind = 'text' | 'lines'

/** Runs a call into a source in the frame of the request it answers. */
type Enter = <R>(fn: () => R) => R

/**
 * A source and the sources spliced into it, read one chunk at a time from the innermost open one, as one body: of
 * text, or of JSON lines.
 */
class ChunkCursor {
  readonly #stack: OpenSource[]
  readonly #enter: Enter
  readonly #failed: (err: unknown) => void
  #released = false
  #kind: BodyKind | undefined
  #bodyType = ''
  /** The default type the first chunk names; `undefined` while none was read, or when a type was declared. */
  type: string | undefined

  /** `failed` hears of a web stream that could not be cancelled. */
  constructor(root: ChunkIterator, enter: Enter, failed: (err: unknown) => void) {
    this.#stack = [{ iterator: root }]
    this.#enter = enter
    this.#failed = failed
  }

  /**
   * The next chunk's bytes, `undefined` at the end of the outermost source. Empty chunks and `undefined` are skipped.
   * `declared` gives the type the route or the handler declared, asked once, at the first chunk. `writeFor` gives the
   * serializer of a row, asked once its value is known. `sent` gives the type the response carries, asked when a chunk
   * is refused.
   */
  async next(
    declared: () => string | undefined,
    writeFor: () => CompiledSerializer | undefined,
    sent: () => string | undefined,
  ): Promise<Uint8Array | undefined> {
    for (;;) {
      const top = this.#stack.at(-1)
      if (top === undefined) {
        return undefined
      }

      const step = await this.#enter(() => top.iterator.next())
      if (step.done) {
        this.#stack.pop()
        continue
      }

      const value = isThenable(step.value) ? await step.value : step.value
      // Released while the read was pending: what it yielded is let go too, or a stream it holds stays open.
      if (this.#released) {
        discardChunk(value, this.#failed)
        return undefined
      }

      const nested = this.#enter(() => openNested(value, this.#failed))
      if (nested !== undefined) {
        this.#stack.push(nested)
        continue
      }

      if (value === undefined || value === '' || (isBytes(value) && toBytes(value).byteLength === 0)) {
        continue
      }

      this.#fixKind(value, declared)
      return this.#encode(value, writeFor, sent)
    }
  }

  get released(): boolean {
    return this.#released
  }

  /** What a Node stream still open has failed with, found by no read yet. */
  get failure(): Error | undefined {
    for (const entry of this.#stack) {
      const failure = entry.failure?.()
      if (failure !== undefined) {
        return failure
      }
    }
    return undefined
  }

  /** Whether the body is of text, known once a chunk was read: its chunks take no serializer. */
  get text(): boolean {
    return this.#kind === 'text'
  }

  /** Releases every source still open, innermost first, once. Not awaited, so a paused source holds no caller. */
  release(reason?: unknown): void {
    if (this.#released) {
      return
    }

    this.#released = true
    // Each entry on its own: one that fails to close must not keep the others, or its own iterator, from being released.
    for (const entry of this.#stack.splice(0).reverse()) {
      try {
        this.#enter(() => entry.close?.(reason))
      } catch {
        // The source is dropped; nothing can answer for it.
      }

      void this.#enter(() => releaseChunks(entry.iterator, reason))
    }
  }

  #fixKind(first: unknown, declared: () => string | undefined): void {
    if (this.#kind !== undefined) {
      return
    }

    const type = declared()
    if (type !== undefined) {
      this.#kind = isJSONType(type) ? 'lines' : 'text'
    } else if (typeof first === 'string') {
      this.#kind = 'text'
      this.type = TEXT
    } else if (isBytes(first)) {
      this.#kind = 'text'
      this.type = MediaType.APPLICATION_OCTET_STREAM
    } else {
      this.#kind = 'lines'
      this.type = MediaType.APPLICATION_NDJSON
    }

    this.#bodyType = type ?? this.type!
  }

  #encode(value: unknown, writeFor: () => CompiledSerializer | undefined, sent: () => string | undefined): Uint8Array {
    if (isBytes(value)) {
      return toBytes(value)
    }

    if (this.#kind === 'text') {
      if (typeof value === 'string') {
        return ENCODER.encode(value)
      }

      throw kindMismatch(value, sent() ?? this.#bodyType)
    }

    // Refused before any serializer runs: one may write a function that has a `toJSON`, or as an empty object.
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw invalidChunk(value, 'it has no JSON form', false)
    }

    const write = writeFor()
    let line: string | undefined
    try {
      line = write === undefined ? JSON.stringify(value) : write(value)
    } catch {
      // A thrown message can quote the row's values, a serializer's or a getter's: a log keeps none of them.
      throw invalidChunk(
        value,
        write !== undefined ? "the route's response schema does not describe it" : 'JSON.stringify cannot write it',
        write !== undefined,
      )
    }

    if (line === undefined) {
      throw invalidChunk(value, 'it has no JSON form', false)
    }

    return ENCODER.encode(`${line}\n`)
  }
}

/**
 * What an iterable answer goes out as: the source read as the response is written, from the first chunk `answer()` read
 * ahead, when it did.
 */
export class ChunkBody {
  #cursor: ChunkCursor | undefined
  /** What the body goes out as, once {@link stream} built it. */
  #bytes: ReadableStream<Uint8Array> | undefined
  readonly #source: ChunkSource | undefined
  #first: Uint8Array | undefined
  #ended: boolean
  // Whether the route or the handler declared a type when the body was shaped.
  readonly #declared: boolean
  // The serializer the read-ahead wrote the first row with, which writes every row after it.
  readonly #write: { readonly write: CompiledSerializer | undefined } | undefined

  private constructor(
    cursor: ChunkCursor | undefined,
    source: ChunkSource | undefined,
    first: Uint8Array | undefined,
    ended: boolean,
    declared: boolean,
    write?: { readonly write: CompiledSerializer | undefined },
  ) {
    this.#cursor = cursor
    this.#source = source
    this.#first = first
    this.#ended = ended
    this.#declared = declared
    this.#write = write
  }

  /** A source nothing has read: opened on the first pull, never started when the body is dropped first. */
  static of(source: ChunkSource, declared: boolean): ChunkBody {
    return new ChunkBody(undefined, source, undefined, false, declared)
  }

  /** A source read up to `first`, written with `write`, or to its end when `first` is undefined. */
  static primed(cursor: ChunkCursor, first: Uint8Array | undefined, write: CompiledSerializer | undefined): ChunkBody {
    return new ChunkBody(cursor, undefined, first, first === undefined, true, { write })
  }

  /** The default type the first chunk names; `undefined` when none was read ahead. */
  get type(): string | undefined {
    return this.#cursor?.type
  }

  /** The body as bytes, its rows written with `status`'s serializer unless the read-ahead chose one already. */
  stream(ctx: Context, status: number): ReadableStream<Uint8Array> {
    const write = this.#write === undefined ? ctx.serializerFor(status) : this.#write.write
    const enter = ctx.requestFrame()
    const bytes = ReadableStream.from<Uint8Array>({
      [Symbol.asyncIterator]: () => ({
        next: () => this.#next(ctx, write, enter),
        return: (reason?: unknown) => this.#release(reason, enter),
      }),
    })
    this.#bytes = bytes
    // The body itself: a closure made for each answer costs a measurable share of a short one.
    ctx[kChunkBody] = this
    return bytes
  }

  /** Whether `payload` is what this body goes out as, its first chunk read ahead already. */
  begun(payload: unknown): boolean {
    return payload === this.#bytes && this.#write !== undefined
  }

  /** What a Node stream this body is reading has failed with, when `payload` is what the body goes out as. */
  failureOf(payload: unknown): Error | undefined {
    return payload === this.#bytes ? this.#cursor?.failure : undefined
  }

  async #next(ctx: Context, write: CompiledSerializer | undefined, enter: Enter): Promise<IteratorResult<Uint8Array>> {
    const first = this.#first
    if (first !== undefined) {
      this.#first = undefined
      return { done: false, value: first }
    }

    if (this.#ended) {
      return DONE
    }

    let cursor: ChunkCursor | undefined
    let chunk: Uint8Array | undefined
    try {
      cursor = this.#cursor ??= new ChunkCursor(
        enter(() => openChunks(this.#source!)),
        enter,
        dropReporter(ctx),
      )
      chunk = await cursor.next(
        () => (this.#declared ? ctx.getHeader('content-type') : undefined),
        () => write,
        () => ctx.getHeader('content-type'),
      )
    } catch (err) {
      // A failure after the release is the cancel's own: the read it was waiting on, failed.
      const cut = cursor?.released !== true
      // A generator that yielded a rejected promise is still paused, and `return()` on a finished one does nothing.
      if (cursor === undefined) {
        // The source did not open: one that is its own iterator is open already, and is let go.
        const own = ownIterator(this.#source)
        if (own !== undefined) {
          void enter(() => releaseChunks(own, err))
        }
      } else {
        cursor.release(err)
      }
      this.#ended = true
      if (cut) {
        // The head may have left already: the log then is all that tells why the body was cut.
        ctx.logger.error(
          { reqId: ctx.req.id, err },
          err instanceof ErrInvalidPayloadType
            ? 'Cannot finish the response body: a chunk was refused'
            : 'Cannot finish the response body: its source failed',
        )
      }
      throw err
    }

    if (chunk === undefined) {
      this.#ended = true
      return DONE
    }

    return { done: false, value: chunk }
  }

  #release(reason: unknown, enter: Enter): Promise<IteratorResult<Uint8Array>> {
    this.#releaseOnce(reason, enter)
    return Promise.resolve(DONE)
  }

  // Not awaited: a source paused at an `await` would hold the cancel until that `await` settles.
  #releaseOnce(reason: unknown, enter: Enter): void {
    this.#ended = true
    if (this.#cursor === undefined) {
      const own = ownIterator(this.#source)
      if (own === undefined) {
        return
      }

      this.#cursor = new ChunkCursor(own, enter, noop)
    }

    this.#cursor.release(reason)
  }
}

/**
 * Reads `source` up to its first chunk and answers `ctx` with it, so a failure before that chunk answers as an error.
 * The source is released when the answer cannot carry it.
 */
async function primeChunks(ctx: Context, source: ChunkSource): Promise<void> {
  // A timeout firing during the read answers 503 instead; a catch handler answering that timeout starts expired.
  const expired = ctx.expired
  const enter = ctx.requestFrame()
  let cursor: ChunkCursor
  try {
    cursor = new ChunkCursor(
      enter(() => openChunks(source)),
      enter,
      dropReporter(ctx),
    )
  } catch (err) {
    // A source that is its own iterator is open already, though it would not hand one out.
    const own = ownIterator(source)
    if (own !== undefined) {
      enter(() => void releaseChunks(own, err))
    }
    throw err
  }
  let first: Uint8Array | undefined
  // The serializer of the status the source may have set before its first chunk, picked once: by the first row when
  // the first chunk is one, else as soon as the first chunk is read, so rows after a chunk of bytes still have it.
  let picked: { readonly write: CompiledSerializer | undefined } | undefined
  const pick = (): { readonly write: CompiledSerializer | undefined } =>
    (picked ??= { write: ctx.serializerFor(ctx.statusCode) })
  // What releases the source while it is read to its first chunk, and nothing answers then: the request's signal, which
  // aborts when the client leaves or a timeout fires, or the client leaving alone for a catch handler answering a
  // timeout, which starts with the request's signal aborted. Aborted already, the source is released unread; during the
  // read, a stream at once and a generator at its next `yield`.
  let abandoned = false
  const abandon = (reason: unknown): void => {
    abandoned = true
    cursor.release(reason)
  }
  const stop = expired ? ctx[kOnClientLeave](abandon) : whenAborted(ctx.signal, abandon)
  if (abandoned) {
    return
  }
  const late = Promise.withResolvers<never>()
  const inTime = ctx[kStartBudget]?.wait(err => {
    // Before the signal aborts with it, which would pass for a client that left.
    stop()
    late.reject(err)
  })
  try {
    const next = cursor.next(
      () => ctx.getHeader('content-type'),
      () => pick().write,
      () => ctx.getHeader('content-type'),
    )
    first = await (inTime === undefined ? next : Promise.race([next, late.promise]))
  } catch (err) {
    // The read the release ended: nobody is left to answer.
    if (abandoned) {
      return
    }

    // Not awaited, as in `ChunkBody`: a source slow to release would hold the error's answer.
    cursor.release(err)
    throw err
  } finally {
    stop()
    inTime?.()
  }

  if (abandoned || ctx.sent || ctx.responded || (ctx.expired && !expired)) {
    cursor.release()
    return
  }

  // A source that ended has no row left to write: no serializer is looked up for it.
  ctx.body(ChunkBody.primed(cursor, first, cursor.text || first === undefined ? undefined : pick().write))
}

/** What is left of a route's timeout for the first chunk of its streamed answer: one budget for each wait there is. */
export class StartBudget {
  #left: Duration
  readonly #expire: (late: (err: Error) => void) => void

  /** `expire` ends the request's time: it hands `late` the error that says so, then aborts the request with it. */
  constructor(left: Duration, expire: (late: (err: Error) => void) => void) {
    this.#left = left
    this.#expire = expire
  }

  /** Calls `late` once the budget is spent. Returns what ends the wait, whose time is taken off the budget. */
  wait(late: (err: Error) => void): () => void {
    const from = performance.now()
    const timer = setTimeout(() => this.#expire(late), Math.ceil(this.#left))
    return () => {
      clearTimeout(timer)
      this.#left = Math.max(this.#left - (performance.now() - from), 0)
    }
  }
}

/**
 * Waits until `payload`, the streamed answer of `ctx`, has its first chunk or has ended, or until nobody waits for it: its
 * client left, or a server close cut the request. Resolves with the body to send, that chunk still in it. Rejects with
 * what the stream failed with first, or with the error of `budget` once that is spent: the stream is then released.
 */
export async function streamStarted(
  ctx: Context,
  payload: HeldStream | ReadableStream<Uint8Array>,
  budget?: StartBudget,
): Promise<HeldStream | ReadableStream<Uint8Array>> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let body = payload
  let unwatch = noop
  if (payload instanceof HeldStream) {
    unwatch = payload.onStarted(resolve, reject)
  } else {
    const { ahead, first } = readAhead(payload)
    body = ahead
    first.then(() => resolve(), reject)
  }
  const stop = ctx[kOnClientLeave](() => resolve())
  const inTime = budget?.wait(err => {
    reject(err)
    release(ctx, body, err)
  })

  try {
    await promise
  } finally {
    unwatch()
    stop()
    inTime?.()
  }
  return body
}

/** `stream` with its first chunk read ahead: a stream that still sends it, and the read, which fails as `stream` does. */
function readAhead(stream: ReadableStream<Uint8Array>): {
  readonly ahead: ReadableStream<Uint8Array>
  readonly first: Promise<unknown>
} {
  const reader = stream.getReader()
  const first = reader.read()
  let next: typeof first | undefined = first
  const ahead = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const step = await (next ?? reader.read())
        next = undefined
        if (step.done) {
          controller.close()
        } else {
          controller.enqueue(step.value)
        }
      },
      cancel: reason => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  )
  return { ahead, first }
}

// Lets go of a body whose time is up. The request itself is the platform's: destroyed, it would take the connection, and
// the answer to the timeout with it.
function release(ctx: Context, body: HeldStream | ReadableStream<Uint8Array>, reason: Error): void {
  if (body instanceof ReadableStream) {
    void body.cancel(reason).catch(noop)
    return
  }

  const source = body.take()
  if (ctx.platform.name !== 'node' || source !== ctx.platform.incoming) {
    ;(source as { destroy?: () => void }).destroy?.()
  }
}

/** Calls `fn` with `signal`'s reason once it aborts, at once if it has. Returns what stops listening. */
export function whenAborted(signal: AbortSignal, fn: (reason: unknown) => void): () => void {
  if (signal.aborted) {
    fn(signal.reason)
    return () => undefined
  }
  const aborted = (): void => fn(signal.reason)
  signal.addEventListener('abort', aborted, { once: true })
  return () => signal.removeEventListener('abort', aborted)
}
