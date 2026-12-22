import {
  close,
  constants,
  createReadStream,
  fstat,
  lstatSync,
  open as openCallback,
  realpathSync,
  type Stats,
} from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'

import {
  ErrHTTPNotFound,
  ErrHTTPPreconditionFailed,
  Responder,
  appendVary,
  byteRanges,
  notModified,
  preconditionFailed,
  rangeHolds,
  selectEncoding,
  type ActionResult,
  type IContext,
  type Validators,
  type VaryReply,
} from '@caffeinejs/http'
import { KiB } from '@caffeinejs/std/bytes'

import { ErrStaticFileUnreadable } from './errors.js'
import {
  ErrStaticManifest,
  REBUILD_SOLUTIONS,
  type Encoding,
  type ManifestFile,
  type ManifestVariant,
} from './manifest/manifest.js'

/**
 * Writes a static answer's `Cache-Control`, unless the response already says `no-store`: what wrote it, such as an
 * authentication scheme renewing a session cookie, made the answer one no cache may keep.
 */
export function writeCacheControl(ctx: IContext, cacheControl: string): IContext {
  const written = ctx.getHeader('cache-control')
  return written !== undefined && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(written)
    ? ctx
    : ctx.header('cache-control', cacheControl)
}

/** What a mount decides about every file it serves, computed once when the mount is built. */
export interface FilePolicy {
  /** `Cache-Control` written on the mount's routes. */
  readonly routeCacheControl: (path: string) => string
  /** `Cache-Control` written by `sendFile`, which cannot see the gate of the route that called it. */
  readonly sendFileCacheControl: (path: string) => string
  /** Extra headers for one file, already checked. */
  readonly headers: (
    path: string,
    file: Pick<ManifestFile, 'type' | 'size' | 'lastModified'>,
  ) => Readonly<Record<string, string>> | undefined
}

/** A mount's root as start-up checks files against it: as given, resolved, and each directory resolved once. */
export interface RootOnDisk {
  /** As `.serve(...)` resolved it, for messages. */
  readonly root: string
  /** Its real path, with every symlink on the way resolved. */
  readonly real: string
  /** Real paths of the directories already resolved under it. */
  readonly directories: Map<string, string>
}

/** One representation of a file, its headers computed once. */
export interface Representation {
  readonly encoding: Encoding | 'identity'
  /** Absolute path of the bytes on disk. */
  readonly path: string
  readonly size: number
  readonly validators: Validators
  /** What a `200` carries, but `Cache-Control`. */
  readonly headers: Readonly<Record<string, string>>
  /** What a `304` carries, but `Cache-Control`. */
  readonly notModified: Readonly<Record<string, string>>
}

/** A manifest entry made ready to answer requests: every representation, and the variants smallest first. */
export interface PreparedFile {
  /** The manifest key. */
  readonly path: string
  /** The manifest's base64 SHA-256 of the file's bytes, or `''` for a file a live mount serves. */
  readonly hash: string
  /**
   * What a live mount saw of the file when it checked it for one request, or `undefined` for a file checked at
   * start-up. The open must find that same file, or the request is a `404`; an open that fails for a reason other
   * than the file's absence is {@link ErrStaticFileUnreadable}.
   */
  readonly live: LiveCheck | undefined
  readonly identity: Representation
  readonly variants: readonly Representation[]
  /** The variants' codings, smallest first, as negotiation takes them. */
  readonly encodings: readonly Encoding[]
  readonly cacheControl: { readonly route: string; readonly sendFile: string }
}

/** A file as a live mount checked it: which file it is, and the size and change time its headers were built from. */
export interface LiveCheck {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
}

/** The part of a request {@link serveFile} reads. */
export interface FileRequest {
  readonly method: string
  header(name: string): string | undefined
}

/** The answer {@link serveFile} decided on: written as status, headers, `Cache-Control`, then the body. */
export interface FileDecision {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  /** Absent on a `416`, which carries `Content-Range` alone. */
  readonly cacheControl: string | undefined
  /** The open file, or nothing for a `HEAD`, a `304` or a `416`. */
  readonly body: Readable | undefined
}

/** How a decision is asked for. */
export interface ServeOptions {
  /** Whose `Cache-Control` to write. */
  readonly via: 'route' | 'sendFile'
  /** Whether preconditions and ranges apply: a `GET` or a `HEAD` answering in place of a `200`. */
  readonly conditional: boolean
}

/** The stream buffer, so a slow reader holds one file descriptor and this much memory. */
const HIGH_WATER_MARK = 64 * KiB

/** `root` as {@link prepareFile} checks files against it. */
export function rootOnDisk(root: string): RootOnDisk {
  return { root, real: realpathSync(root), directories: new Map() }
}

/**
 * Checks one manifest entry against the disk and computes its headers: every representation is a regular file of
 * the size the manifest says, inside the root.
 *
 * Synchronous: it runs at start-up, before the server listens, where one `lstat` per file costs a fraction of what
 * the thread pool adds to an asynchronous one, and each directory is resolved once.
 *
 * @throws {@link ErrStaticManifest} naming the file that is missing, of another size, not a regular file, or outside
 * the root
 */
export function prepareFile(disk: RootOnDisk, path: string, entry: ManifestFile, policy: FilePolicy): PreparedFile {
  const variants = (Object.entries(entry.variants) as Array<[Encoding, ManifestVariant]>).toSorted(
    ([, a], [, b]) => a.size - b.size,
  )
  const lastModified = new Date(entry.lastModified)
  const extra = policy.headers(path, entry)

  const representation = (encoding: Encoding | 'identity', file: string, size: number, hash: string): Representation =>
    representationOf(encoding, checked(disk, file, size), size, { etag: `"${hash}"`, lastModified }, entry.type, extra)

  const identity = representation('identity', path, entry.size, entry.hash)
  const prepared = variants.map(([encoding, variant]) =>
    representation(encoding, variant.path, variant.size, variant.hash),
  )

  return {
    path,
    hash: entry.hash,
    identity,
    variants: prepared,
    encodings: variants.map(([encoding]) => encoding),
    cacheControl: { route: policy.routeCacheControl(path), sendFile: policy.sendFileCacheControl(path) },
    live: undefined,
  }
}

/** One representation's headers, computed as {@link prepareFile} computes them, for a file already checked on disk. */
export function representationOf(
  encoding: Encoding | 'identity',
  absolute: string,
  size: number,
  validators: { readonly etag: string; readonly lastModified: Date },
  type: string,
  extra: Readonly<Record<string, string>> | undefined,
): Representation {
  const headers: Record<string, string> = {
    'content-type': type,
    'content-length': String(size),
    etag: validators.etag,
    'last-modified': validators.lastModified.toUTCString(),
    'x-content-type-options': 'nosniff',
  }

  if (encoding === 'identity') {
    headers['accept-ranges'] = 'bytes'
  } else {
    headers['content-encoding'] = encoding
  }

  Object.assign(headers, extra)
  delete headers.vary
  varyOf(headers, extra?.vary)

  const notModifiedHeaders: Record<string, string> = {
    etag: headers.etag!,
    'last-modified': headers['last-modified']!,
  }
  // RFC 9110 §15.4.5 retains cache metadata from the corresponding 200 response.
  for (const name of ['content-location', 'date', 'expires', 'vary']) {
    const value = headers[name]
    if (value !== undefined) {
      notModifiedHeaders[name] = value
    }
  }

  return {
    encoding,
    path: absolute,
    size,
    validators,
    headers: Object.freeze(headers),
    notModified: Object.freeze(notModifiedHeaders),
  }
}

/**
 * Decides the answer to a request for `file`: negotiate the coding, check the preconditions on the representation
 * chosen, take a range of the identity, then open the file. Nothing is written here; the caller writes the decision.
 *
 * A request carrying `Range` gets identity, so offsets mean what the client thinks, unless the client refuses
 * identity, when the range is ignored. One range is a `206`, a range past the end a `416`, and anything else the
 * whole `200`. A client that accepts no representation on disk gets identity, for a plugin that compresses to code.
 *
 * @throws {@link ErrHTTPPreconditionFailed} when `If-Match` or `If-Unmodified-Since` no longer holds
 * @throws ErrStaticManifest for a file checked at start-up that it cannot open: the application's error handler
 * answers it, a 500 by default
 * @throws {@link ErrStaticFileUnreadable} for a live file it cannot open for a reason other than its absence: the
 * application's error handler answers it, a 500 by default
 */
export async function serveFile(
  file: PreparedFile,
  request: FileRequest,
  options: ServeOptions,
): Promise<FileDecision> {
  const cacheControl = options.via === 'route' ? file.cacheControl.route : file.cacheControl.sendFile
  const range = options.conditional && request.method === 'GET' ? request.header('range') : undefined
  const acceptEncoding = request.header('accept-encoding')

  // A range is of the identity's bytes: taken when the client accepts identity, ignored when it does not.
  const ranged = range !== undefined && selectEncoding(acceptEncoding, []) === 'identity'
  const selected = ranged ? file.identity : representationFor(file, acceptEncoding)

  if (options.conditional) {
    if (preconditionFailed(request.header('if-match'), request.header('if-unmodified-since'), selected.validators)) {
      throw new ErrHTTPPreconditionFailed()
    }

    if (notModified(request.header('if-none-match'), request.header('if-modified-since'), selected.validators)) {
      return { status: 304, headers: selected.notModified, cacheControl, body: undefined }
    }
  }

  if (request.method === 'HEAD') {
    return { status: 200, headers: selected.headers, cacheControl, body: undefined }
  }

  if (ranged && rangeHolds(request.header('if-range'), selected.validators)) {
    const ranges = byteRanges(range, selected.size)

    if (ranges === 'unsatisfiable') {
      return {
        status: 416,
        headers: { 'content-range': `bytes */${selected.size}` },
        cacheControl: undefined,
        body: undefined,
      }
    }

    // Several ranges are served whole: RFC 9110 §14.2 lets a server ignore Range, and clients ask for one.
    if (ranges !== undefined && ranges.length === 1) {
      const [[start, end]] = ranges as [readonly [number, number]]
      const headers = {
        ...selected.headers,
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${selected.size}`,
      }

      return { status: 206, headers, cacheControl, body: await openFile(selected, file.live, start, end) }
    }
  }

  return { status: 200, headers: selected.headers, cacheControl, body: await openFile(selected, file.live) }
}

/**
 * Writes a decision's headers on a reply. `Vary` is merged with what is already there, which a CORS plugin or the
 * handler may have written: replacing it would let a shared cache answer one `Origin` with another's response.
 */
export function writeHeaders(reply: VaryReply, headers: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(headers)) {
    if (name === 'vary') {
      appendVary(
        reply,
        headers.vary!.split(',').map(name => name.trim()),
      )
    } else {
      reply.header(name, headers[name]!)
    }
  }
}

function representationFor(file: PreparedFile, acceptEncoding: string | undefined): Representation {
  const encoding = selectEncoding(acceptEncoding, file.encodings)

  return encoding === undefined || encoding === 'identity'
    ? file.identity
    : file.variants[file.encodings.indexOf(encoding)]!
}

async function openFile(
  representation: Representation,
  live: LiveCheck | undefined,
  start = 0,
  // The last byte, always given: without it the stream reads once more to find the end, a read syscall per response.
  end = Math.max(representation.size - 1, 0),
): Promise<Readable> {
  let fd: number

  try {
    fd = await openDescriptor(representation.path)
  } catch (err) {
    // A live mount checked the file for this request alone: missing now, it has gone since.
    if (live !== undefined) {
      throw namesNothing(err)
        ? new ErrHTTPNotFound()
        : new ErrStaticFileUnreadable(representation.path, err as NodeJS.ErrnoException)
    }

    // The file was there at start-up, so the deployment changed under a running server.
    const failure = new ErrStaticManifest(
      representation.path,
      'it cannot be opened, though it was there at start-up',
      'Restart the server after replacing the files it serves',
    )
    failure.cause = err
    throw failure
  }

  if (live !== undefined) {
    if (!(await stillChecked(fd, representation.path, live))) {
      await closeDescriptor(fd)
      throw new ErrHTTPNotFound()
    }
  } else {
    let stats: Stats

    try {
      stats = await statDescriptor(fd)
    } catch (err) {
      await closeDescriptor(fd)
      const failure = new ErrStaticManifest(
        representation.path,
        'it opened but cannot be inspected',
        'Restart the server after replacing the files it serves',
      )
      failure.cause = err
      throw failure
    }

    // A FIFO swapped in opens at once and reads as empty: streamed, it would end short of the length the headers state.
    if (!stats.isFile()) {
      await closeDescriptor(fd)
      throw new ErrStaticManifest(
        representation.path,
        'it is no longer a regular file, though it was one at start-up',
        'Restart the server after replacing the files it serves',
      )
    }
  }

  // A descriptor rather than a `FileHandle`: its stream reads with callbacks, not a promise per chunk. It closes the
  // descriptor when it ends or is destroyed, which the server does when the client goes away.
  return createReadStream('', { fd, start, end, highWaterMark: HIGH_WATER_MARK })
}

/**
 * Whether the open file `fd` is the one a live mount checked at `path`: the same file, of the size and change time its
 * headers state, and `path` still reaches it through no symlink. A file renamed into place, or a directory swapped for
 * a symlink, since the check is not.
 */
async function stillChecked(fd: number, path: string, live: LiveCheck): Promise<boolean> {
  try {
    const opened = await statDescriptor(fd)

    if (
      opened.dev !== live.dev ||
      opened.ino !== live.ino ||
      opened.size !== live.size ||
      opened.mtimeMs !== live.mtimeMs ||
      (await realpath(path)) !== path
    ) {
      return false
    }

    // Read after the path resolved to itself: what it names now is the file that is open.
    const named = await lstat(path)

    return named.dev === opened.dev && named.ino === opened.ino
  } catch {
    return false
  }
}

function statDescriptor(fd: number): Promise<Stats> {
  return new Promise((resolve, reject) => fstat(fd, (err, stats) => (err === null ? resolve(stats) : reject(err))))
}

function closeDescriptor(fd: number): Promise<void> {
  return new Promise(resolve => close(fd, () => resolve()))
}

/** Whether `err`, a live mount's failure to reach a path, says it names nothing: absent, under a file, or a symlink. */
export function namesNothing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
}

function openDescriptor(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // A symlink swapped in after start-up is refused at open, and `O_NONBLOCK` keeps a FIFO swapped in from holding the
    // open before it is refused. Where a platform has neither flag it is undefined, which `|` reads as 0.
    openCallback(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, (err, fd) =>
      err === null ? resolve(fd) : reject(err),
    )
  })
}

/** Where `file` is, once it is known to be a regular file of `size` bytes whose directory resolves inside the root. */
function checked(disk: RootOnDisk, file: string, size: number): string {
  const { root, real } = disk
  const absolute = join(real, file)
  let stats

  try {
    stats = lstatSync(absolute)
  } catch {
    throw new ErrStaticManifest(root, `"${file}" is listed but missing`, ...REBUILD_SOLUTIONS)
  }

  // Not a symlink itself, so only a symlinked directory on the way could move it elsewhere.
  if (!stats.isFile()) {
    throw new ErrStaticManifest(
      root,
      `"${file}" is not a regular file`,
      'Replace it with the file itself',
      ...REBUILD_SOLUTIONS,
    )
  }

  const directory = dirname(absolute)
  let resolved = disk.directories.get(directory)

  if (resolved === undefined) {
    resolved = realpathSync(directory)
    disk.directories.set(directory, resolved)
  }

  if (resolved !== real && !resolved.startsWith(real + sep)) {
    throw new ErrStaticManifest(
      root,
      `"${file}" resolves outside the root`,
      'Replace the symlinked directory with the files themselves',
    )
  }

  if (stats.size !== size) {
    throw new ErrStaticManifest(
      root,
      `"${file}" is ${stats.size} bytes, and the manifest says ${size}`,
      ...REBUILD_SOLUTIONS,
    )
  }

  return absolute
}

/**
 * Writes `Vary` into `headers`: what `headers(file)` asked for, merged with `Accept-Encoding`. A file without variants
 * varies too: a plugin that compresses may code it, and a shared cache must not answer one coding with the other.
 */
function varyOf(headers: Record<string, string>, given: string | undefined): void {
  const reply = {
    getHeader: (name: string) => headers[name],
    header: (name: string, value: string) => {
      headers[name] = value
    },
  }

  if (given !== undefined) {
    appendVary(reply, given.split(','))
  }

  appendVary(reply, ['Accept-Encoding'])
}

/**
 * Answers with one file a mount lists: from its own route, or from a handler through `sendFile`.
 *
 * A route's answer applies preconditions and a range whatever status the request has; `sendFile`'s applies them to a
 * `GET` or a `HEAD` the handler left at `200`, and keeps a status it set, with the whole file.
 */
export class FileResponder extends Responder {
  constructor(
    readonly file: PreparedFile,
    readonly via: 'route' | 'sendFile',
  ) {
    super()
  }

  async respond(ctx: IContext): Promise<ActionResult> {
    const method = ctx.req.method
    const conditional = this.via === 'route' || ((method === 'GET' || method === 'HEAD') && ctx.statusCode === 200)
    // Read before the open: it aborts when the handler times out or the client leaves while the file opens.
    const signal = ctx.signal
    const decision = await serveFile(
      this.file,
      { method, header: name => ctx.req.header(name) },
      { via: this.via, conditional },
    )

    // Nothing will send the file, so nothing would close it.
    if (signal.aborted) {
      decision.body?.destroy()

      return undefined
    }

    writeHeaders(ctx.status(conditional ? decision.status : ctx.statusCode), decision.headers)

    if (decision.cacheControl !== undefined) {
      writeCacheControl(ctx, decision.cacheControl)
    }

    // A HEAD is answered through the GET, and an empty payload is written with `Content-Length: 0`: an empty stream
    // keeps the file's length. A `304` has no length to keep, and a stream would have the server label it
    // `application/octet-stream`.
    return (
      decision.body ??
      (method === 'HEAD' && decision.headers['content-length'] !== undefined ? Readable.from([]) : undefined)
    )
  }
}
