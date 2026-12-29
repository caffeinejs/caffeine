import { formatBytes, type ByteSize } from '@caffeinejs/std/bytes'

import { ErrCaffeineWebApplication } from '../error/common.js'
import { ErrHTTPBadRequest } from '../error/http.js'
import { parsePartHead, type PartHead } from './_headers.js'
import { MultipartParser } from './_parser.js'
import { ErrMultipartBodyBuffered, ErrMultipartLimit, ErrMultipartPartSkipped } from './errors.js'

/** A text part of a multipart body, read whole. */
export interface MultipartField {
  readonly kind: 'field'
  readonly name: string
  /** Decoded as UTF-8, whatever charset the part or a `_charset_` field names. */
  readonly value: string
  /** The part's `Content-Type` as the client declared it, `text/plain` when it declared none. */
  readonly type: string
}

/** A file part of a multipart body, its bytes as a stream. */
export interface MultipartFile {
  readonly kind: 'file'
  readonly name: string
  /** One file name, never a path, as the client declared it: never verified. Empty when the client sent none. */
  readonly filename: string
  /** The part's `Content-Type` as the client declared it, never verified. */
  readonly type: string
  /**
   * The file's bytes, read from the request as they are pulled. A chunk is a view of the request's bytes: copy it
   * before writing into it or transferring its buffer.
   */
  readonly stream: ReadableStream<Uint8Array>
}

/** One part of a multipart body. */
export type MultipartPart = MultipartField | MultipartFile

/** What one multipart body is held to. */
export interface MultipartLimits {
  readonly maxFileSize: ByteSize | undefined
  readonly maxFieldSize: ByteSize
  readonly maxFiles: number
  readonly maxFields: number
}

/** A file part's stream, as it is delivered. */
interface OpenFile {
  controller: ReadableStreamDefaultController<Uint8Array>
  /** Closed, failed or skipped: nothing more is enqueued. */
  finished: boolean
  /** Its consumer cancelled it: it is skipped silently. */
  cancelled: boolean
}

/** A failure queued after the events before it. */
class Failure {
  constructor(readonly error: unknown) {}
}

/** What the queue holds: a field whole, and a file as its head, its bytes, then its end. */
type Event = MultipartField | PartHead | Uint8Array | typeof PART_END | Failure

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

const PART_END = Symbol('part end')
const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }
// Fetch's "UTF-8 decode without BOM": not fatal, and a BOM is kept.
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * A request's multipart body, read once and forward: as it arrives with {@link parts}, {@link stream} and
 * {@link streams}, or buffered with {@link formData}, {@link file} and {@link files}.
 */
export class MultipartBody {
  readonly #source: ReadableStream<Uint8Array>
  readonly #limits: MultipartLimits
  readonly #parser: MultipartParser

  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  /** The one source read in flight. */
  #reading: Promise<void> | undefined
  /** The source has ended, or will not be read again. */
  #ended = false
  /** The closing delimiter was read. */
  #closed = false
  #failed = false
  #failure: unknown

  /** One chunk's events, drained before the next read. */
  #queue: Event[] = []
  #next = 0

  /** The file part whose stream is being delivered. */
  #file: OpenFile | undefined
  /** `next()` calls, served in the order made. */
  #turn: Promise<unknown> = Promise.resolve()
  #form: Promise<FormData> | undefined
  /** `formData()` failed, with `#formFailure`. */
  #formFailed = false
  #formFailure: unknown

  // What the sink reads as heads and fields arrive.
  #files = 0
  #fields = 0
  /**
   * The bytes of the file being read, counted under a `maxFileSize` as they arrive whether or not the handler reads
   * them.
   */
  #fileSize = 0
  /** The head of the field being gathered. */
  #field: PartHead | undefined
  #fieldChunks: Uint8Array[] = []
  #fieldSize = 0

  constructor(source: ReadableStream<Uint8Array>, boundary: string, limits: MultipartLimits) {
    this.#source = source
    this.#limits = limits
    this.#parser = new MultipartParser(boundary, {
      onHead: block => this.#onHead(block),
      onData: chunk => this.#onData(chunk),
      onPartEnd: () => this.#onPartEnd(),
      onEnd: () => {
        this.#closed = true
      },
    })
  }

  /** Every part not yet read, in the order sent, a file as a stream. */
  parts(): AsyncIterableIterator<MultipartPart> {
    let returned = false
    const iterator: AsyncIterableIterator<MultipartPart> = {
      next: () => (returned ? Promise.resolve(DONE) : this.#nextPart()),
      return: () => {
        returned = true
        return Promise.resolve(DONE)
      },
      [Symbol.asyncIterator]: () => iterator,
    }
    return iterator
  }

  /**
   * Every part not yet read, buffered: every call returns the same `FormData`. Compare a file's `type` by its media
   * type alone, since the runtime may add a charset to it.
   */
  formData(): Promise<FormData> {
    this.#form ??= this.#readForm().catch((err: unknown) => {
      this.#formFailed = true
      this.#formFailure = err
      throw err
    })
    return this.#form
  }

  /** The first file of {@link formData}, or the first under the field `name`. */
  async file(name?: string): Promise<File | undefined> {
    const form = await this.formData()
    for (const value of name === undefined ? form.values() : form.getAll(name)) {
      if (value instanceof File) {
        return value
      }
    }
    return undefined
  }

  /** Every file of {@link formData}, in the order sent. */
  async files(): Promise<File[]> {
    const form = await this.formData()
    return [...form.values()].filter(value => value instanceof File)
  }

  /**
   * The first file not yet read, or the first under the field `name`, as a stream; `undefined` when none is left. The
   * parts before it are dropped, and asking for another part drops what is left of it.
   *
   * @throws ErrMultipartBodyBuffered when the body was buffered.
   */
  async stream(name?: string): Promise<MultipartFile | undefined> {
    for await (const file of this.#streamFiles()) {
      if (name === undefined || file.name === name) {
        return file
      }
    }
    return undefined
  }

  /**
   * Every file not yet read, in the order sent, each as a stream; the fields are dropped. Asking for the next file
   * drops what is left of the one before.
   *
   * @throws ErrMultipartBodyBuffered when the body was buffered.
   */
  streams(): AsyncIterableIterator<MultipartFile> {
    this.#refuseBuffered()
    return this.#streamFiles()
  }

  #nextPart(): Promise<IteratorResult<MultipartPart>> {
    if (this.#form !== undefined) {
      return Promise.resolve(DONE)
    }

    const turn = this.#turn.then(async (): Promise<IteratorResult<MultipartPart>> => {
      const event = await this.#advance()
      if (event === undefined) {
        return DONE
      }
      return { done: false, value: isField(event) ? event : this.#openFile(event) }
    })
    this.#turn = turn.catch(() => undefined)
    return turn
  }

  // Each file not yet read. Checked before every step: formData() may be called between two of them.
  async *#streamFiles(): AsyncGenerator<MultipartFile, void, undefined> {
    const parts = this.parts()
    for (;;) {
      this.#refuseBuffered()
      const next = await parts.next()
      if (next.done) {
        return
      }
      if (next.value.kind === 'file') {
        yield next.value
      }
    }
  }

  // formData() claims the body once it is called: the failure it met, when it failed, any other state a refusal.
  #refuseBuffered(): void {
    if (this.#form === undefined) {
      return
    }
    if (this.#formFailed) {
      throw this.#formFailure
    }
    throw new ErrMultipartBodyBuffered()
  }

  async #readForm(): Promise<FormData> {
    // A `next()` already asked for is served its part first.
    await this.#turn

    const form = new FormData()
    for (;;) {
      const event = await this.#advance()
      if (event === undefined) {
        return form
      }
      if (isField(event)) {
        form.append(event.name, event.value)
      } else {
        form.append(event.name, await this.#gatherFile(event))
      }
    }
  }

  // The next field or file head, skipping what is left of the open file; `undefined` once the pass is over.
  async #advance(): Promise<MultipartField | PartHead | undefined> {
    const open = this.#file
    if (open !== undefined) {
      this.#file = undefined
      if (!open.finished) {
        open.finished = true
        if (!open.cancelled) {
          open.controller.error(new ErrMultipartPartSkipped())
        }
      }
    }

    for (;;) {
      const event = await this.#take()
      if (event === undefined) {
        return undefined
      }
      // The bytes and the end of a file skipped are dropped.
      if (!ArrayBuffer.isView(event) && event !== PART_END) {
        return event as MultipartField | PartHead
      }
    }
  }

  // A file part's bytes, gathered whole.
  async #gatherFile(head: PartHead): Promise<File> {
    const chunks: Uint8Array[] = []
    for (;;) {
      const event = this.#poll() ?? (await this.#take())
      // Its end, the only event after its bytes: a body that ends inside a file fails in `#take`.
      if (!ArrayBuffer.isView(event)) {
        // A request's bytes are never shared memory.
        return new File(chunks as Uint8Array<ArrayBuffer>[], head.filename!, { type: head.type })
      }
      chunks.push(event)
    }
  }

  #openFile(head: PartHead): MultipartFile {
    const state: OpenFile = {
      controller: undefined as unknown as ReadableStreamDefaultController<Uint8Array>,
      finished: false,
      cancelled: false,
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        start: controller => {
          state.controller = controller
        },
        pull: () => this.#pullFile(state),
        cancel: () => {
          state.cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    this.#file = state

    return { kind: 'file', name: head.name, filename: head.filename!, type: head.type, stream }
  }

  // Enqueues every queued byte of the file, reading the source while none is queued; closes it at its end.
  async #pullFile(state: OpenFile): Promise<void> {
    for (;;) {
      // A stream its consumer cancelled takes nothing more: the next part drops what is left of it.
      if (state.finished || state.cancelled || this.#failed || this.#file !== state) {
        return
      }

      let enqueued = false
      while (ArrayBuffer.isView(this.#queue[this.#next])) {
        state.controller.enqueue(this.#shift() as Uint8Array)
        enqueued = true
      }

      const event = this.#queue[this.#next]
      if (event === PART_END) {
        this.#shift()
        state.finished = true
        this.#file = undefined
        state.controller.close()
        return
      }
      if (event instanceof Failure) {
        this.#shift()
        this.#fail(event.error)
        return
      }

      // Bytes handed over end the pull. So would a source that has ended, or another part's event once another reader
      // has moved on, though neither is reached: the parser queues a failure for a body that ends inside a file.
      if (enqueued || this.#ended || event !== undefined) {
        return
      }
      await this.#read()
    }
  }

  // The next event, reading the source as needed; `undefined` once the source has ended and every event is taken.
  async #take(): Promise<Event | undefined> {
    for (;;) {
      const event = this.#poll()
      if (event !== undefined) {
        return event
      }
      if (this.#ended) {
        return undefined
      }
      await this.#read()
    }
  }

  // The next queued event, without reading the source; `undefined` when none is queued.
  #poll(): Event | undefined {
    if (this.#failed) {
      throw this.#failure
    }
    if (this.#next >= this.#queue.length) {
      return undefined
    }
    const event = this.#shift()
    if (event instanceof Failure) {
      this.#fail(event.error)
      throw event.error
    }
    return event
  }

  #shift(): Event {
    const event = this.#queue[this.#next++]
    if (this.#next === this.#queue.length) {
      this.#queue.length = 0
      this.#next = 0
    }
    return event
  }

  // The one source read: whoever needs bytes awaits it, then looks at the state again. The reader is taken before the
  // read is stored: a source another reader holds refuses it now, and a later call asks again.
  #read(): Promise<void> {
    if (this.#reading === undefined) {
      const reader = (this.#reader ??= this.#source.getReader())
      this.#reading = this.#readSource(reader)
    }
    return this.#reading
  }

  // Clears `#reading` as it settles: its first `await` is the source's read, so that is after `#read` stored it.
  async #readSource(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      let result: ReadResult
      try {
        result = await reader.read()
      } catch (err) {
        // A stream that fails part-way is a client that left; an answer the stream carries, such as a 413, stands.
        this.#ended = true
        this.#queue.push(
          new Failure(
            err instanceof ErrCaffeineWebApplication ? err : new ErrHTTPBadRequest('The request body was cut short'),
          ),
        )
        return
      }

      if (result.done) {
        this.#ended = true
        if (!this.#closed) {
          try {
            this.#parser.end()
          } catch (err) {
            this.#queue.push(new Failure(err))
          }
        }
        return
      }

      // After the closing delimiter the source is still read to its end, its bytes dropped.
      if (this.#closed) {
        return
      }

      try {
        this.#parser.write(result.value)
      } catch (err) {
        this.#ended = true
        this.#queue.push(new Failure(err))
        await reader.cancel(err).catch(() => undefined)
      }
    } finally {
      this.#reading = undefined
    }
  }

  // Every later call meets `error`; the open file's stream fails with it. Called only before the body has failed:
  // `#take` throws, and `#pullFile` returns, once it has.
  #fail(error: unknown): void {
    this.#failed = true
    this.#failure = error
    this.#queue = []
    this.#next = 0

    const open = this.#file
    if (open !== undefined && !open.finished && !open.cancelled) {
      open.finished = true
      open.controller.error(error)
    }
  }

  #onHead(block: Uint8Array): void {
    const head = parsePartHead(block)
    const limits = this.#limits

    if (head.filename === undefined) {
      if (++this.#fields > limits.maxFields) {
        throw new ErrMultipartLimit('maxFields', `The multipart body has more than ${limits.maxFields} fields`)
      }
      this.#field = head
      this.#fieldChunks = []
      this.#fieldSize = 0
      return
    }

    if (++this.#files > limits.maxFiles) {
      throw new ErrMultipartLimit('maxFiles', `The multipart body has more than ${limits.maxFiles} files`)
    }
    this.#field = undefined
    this.#fileSize = 0
    this.#queue.push(head)
  }

  #onData(chunk: Uint8Array): void {
    if (this.#field === undefined) {
      const max = this.#limits.maxFileSize
      if (max !== undefined) {
        this.#fileSize += chunk.byteLength
        if (this.#fileSize > max) {
          throw new ErrMultipartLimit('maxFileSize', `A file in the multipart body is larger than ${formatBytes(max)}`)
        }
      }
      this.#queue.push(chunk)
      return
    }

    this.#fieldSize += chunk.byteLength
    const max = this.#limits.maxFieldSize
    if (this.#fieldSize > max) {
      throw new ErrMultipartLimit('maxFieldSize', `A field in the multipart body is larger than ${formatBytes(max)}`)
    }
    this.#fieldChunks.push(chunk)
  }

  #onPartEnd(): void {
    const head = this.#field
    if (head === undefined) {
      this.#queue.push(PART_END)
      return
    }

    const value = UTF8.decode(join(this.#fieldChunks, this.#fieldSize))
    this.#field = undefined
    this.#fieldChunks = []

    this.#queue.push({ kind: 'field', name: head.name, value, type: head.type })
  }
}

function isField(event: MultipartField | PartHead): event is MultipartField {
  return (event as MultipartField).kind === 'field'
}

function join(chunks: readonly Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) {
    return chunks[0]
  }

  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
