import { Buffer } from 'node:buffer'
import { posix } from 'node:path'

import { errMessage } from '@caffeinejs/std/err'

/** A content coding a file has a variant in. The manifest keys variants by it. */
export type Encoding = 'br' | 'gzip' | 'zstd'

/** The format version this package writes and reads. */
export const MANIFEST_VERSION = 1

/** The manifest's file name, at the root it describes. */
export const MANIFEST_FILE = 'static.manifest.json'

const ENCODINGS: readonly string[] = ['br', 'gzip', 'zstd'] satisfies readonly Encoding[]

const EXTENSION: Readonly<Record<Encoding, string>> = { br: 'br', gzip: 'gz', zstd: 'zst' }

/**
 * Which paths with a segment starting with `.` are served: `'well-known'` serves `.well-known/` at the root alone,
 * `'ignore'` none, `'deny'` none and answers `403` on a live mount, `'allow'` all. A build reads `'deny'` as `'ignore'`.
 */
export type DotfilePolicy = 'well-known' | 'ignore' | 'deny' | 'allow'

/**
 * The directory under a root where the build keeps every variant, named by its file's name and the hashes of its file
 * and its own.
 */
export const VARIANT_DIRECTORY = '.static-variants'

/** At most this many characters of a file's name start the names of its variants. */
const VARIANT_NAME_LENGTH = 64

/**
 * The start of the name of every variant of the file at root-relative `path` whose bytes hash to `file` (base64):
 * its name, lowercased, with each character outside `[a-z0-9._-]` and a leading `.` replaced by `_`, cut to 64
 * characters, then the start of its hash. The same on any file system: one that ignores case or normalizes Unicode
 * reads no two names of the build as one.
 */
export function variantStem(path: string, file: string): string {
  const name = posix
    .basename(path)
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/gu, '_')
    .replace(/^\./, '_')
    .slice(0, VARIANT_NAME_LENGTH)

  return `${VARIANT_DIRECTORY}/${name}.${shortHash(file)}`
}

/**
 * Where the build keeps the variant in `encoding` of the file at root-relative `path` whose bytes hash to `file`,
 * the variant's own hashing to `variant` (both base64), and the one path a manifest may list it at: its file's name
 * and the start of both hashes.
 */
export function variantPath(path: string, file: string, variant: string, encoding: Encoding): string {
  return `${variantStem(path, file)}.${shortHash(variant)}.${EXTENSION[encoding]}`
}

/** The first 8 bytes of a base64 SHA-256, in lowercase hex, which a file system that ignores case reads as written. */
function shortHash(hash: string): string {
  return Buffer.from(hash, 'base64').toString('hex', 0, 8)
}

/** The rule that keeps root-relative `path` out by its name: the build's variant directory, a dotfile, or the manifest. */
export function pathRule(path: string, dotfiles: DotfilePolicy): 'variant' | 'dotfile' | 'manifest' | undefined {
  if (path === VARIANT_DIRECTORY || path.startsWith(`${VARIANT_DIRECTORY}/`)) {
    return 'variant'
  }

  if (
    dotfiles !== 'allow' &&
    path
      .split('/')
      .some(
        (segment, i) => segment.startsWith('.') && !(dotfiles === 'well-known' && i === 0 && segment === '.well-known'),
      )
  ) {
    return 'dotfile'
  }

  if (path === MANIFEST_FILE) {
    return 'manifest'
  }

  return undefined
}

/** Whether a glob of `globs` matches root-relative `path`, a segment starting with `.` included. */
export function matchesAny(path: string, globs: readonly string[]): boolean {
  if (globs.length === 0) {
    return false
  }

  // `matchesGlob` never matches a segment starting with `.` with a wildcard. The path and the glob both have each
  // leading `.` turned into `\u0001`, a character `nameProblem` refuses, so no real name collides with it: `secret/**`
  // then matches `secret/.env`, and `.well-known/*.txt` matches `.well-known/.note.txt`. The path as written is tried
  // too, for a dot a glob writes inside a group.
  const neutral = undotted(path)

  return globs.some(glob => posix.matchesGlob(path, glob) || posix.matchesGlob(neutral, undottedGlob(glob)))
}

/** The extglob operators: each opens a group whose `|`-separated patterns start where the group does. */
const EXTGLOB = new Set(['@', '!', '+', '*', '?'])

/**
 * `glob` with each `.` that could match the first character of a segment turned into `\u0001`, as {@link undotted}
 * turns the path's: a `.` that starts a segment, one that starts a pattern of a `{…}` or `@(…)` group starting one, and
 * one in a `[…]` set standing first in one. Every other character keeps its meaning.
 */
function undottedGlob(glob: string): string {
  const state: GlobState = { first: true, groups: [] }
  let out = ''

  for (let i = 0; i < glob.length;) {
    const [text, length] = undottedStep(glob, i, state)
    out += text
    i += length
  }

  return out
}

/** Where {@link undottedGlob} stands: whether the next character starts a segment, and the groups open around it. */
interface GlobState {
  first: boolean
  /** Each open group's closing character, and whether its patterns start a segment. */
  readonly groups: Array<{ readonly close: string; readonly first: boolean }>
}

/** The text {@link undottedGlob} writes for the syntax at `i` of `glob`, and how many characters it reads. */
function undottedStep(glob: string, i: number, state: GlobState): [string, number] {
  const char = glob[i]!
  const group = state.groups.at(-1)

  if (char === '/') {
    state.first = true
    return [char, 1]
  }

  if (char === '{' || (char === '(' && EXTGLOB.has(glob[i - 1] ?? ''))) {
    state.groups.push({ close: char === '{' ? '}' : ')', first: state.first })
    return [char, 1]
  }

  if (group?.close === char) {
    state.groups.pop()
    state.first = false
    return [char, 1]
  }

  if (group !== undefined && (char === ',' || char === '|')) {
    state.first = group.first
    return [char, 1]
  }

  if (char === '[') {
    const set = setAt(glob, i)
    const text = state.first ? set.replaceAll('.', '\u0001') : set
    state.first = false
    return [text, set.length]
  }

  const text = state.first && char === '.' ? '\u0001' : char
  // An extglob operator leaves the segment's start to the group it opens.
  state.first = state.first && EXTGLOB.has(char) && glob[i + 1] === '('
  return [text, 1]
}

/** The `[…]` set that starts at `i` of `glob`, a `]` first in it included, or `[` alone when nothing closes it. */
function setAt(glob: string, i: number): string {
  let from = i + 1

  if (glob[from] === '!' || glob[from] === '^') {
    from++
  }

  if (glob[from] === ']') {
    from++
  }

  const end = glob.indexOf(']', from)

  return end === -1 ? '[' : glob.slice(i, end + 1)
}

/** `path` with each segment's leading `.` turned into `\u0001`. */
function undotted(path: string): string {
  return path
    .split('/')
    .map(segment => (segment.startsWith('.') ? `\u0001${segment.slice(1)}` : segment))
    .join('/')
}

/**
 * What a mount does with root-relative `path`, a file's or a directory's: serve it, hide it (a `404`), or deny it (a
 * `403`, `'deny'` only). A path under a hidden directory is hidden.
 */
export function pathServed(
  path: string,
  rules: { readonly dotfiles: DotfilePolicy; readonly exclude: readonly string[] },
): 'serve' | 'hide' | 'deny' {
  if (path === '') {
    return 'serve'
  }

  const rule = pathRule(path, rules.dotfiles)

  if (rule === 'dotfile' && rules.dotfiles === 'deny') {
    return 'deny'
  }

  if (rule !== undefined) {
    return 'hide'
  }

  return covers(path, rules.exclude) ? 'hide' : 'serve'
}

/** Whether a glob of `globs` matches root-relative `path` or a directory it is under. */
export function covers(path: string, globs: readonly string[]): boolean {
  if (globs.length === 0) {
    return false
  }

  let at = -1

  // Each directory on the way, then the path itself.
  do {
    at = path.indexOf('/', at + 1)

    if (matchesAny(at === -1 ? path : path.slice(0, at), globs)) {
      return true
    }
  } while (at !== -1)

  return false
}

/** A base64 hash as a URL or a file name can carry it: base64url, without padding. */
export function base64URL(hash: string): string {
  let end = hash.length

  while (end > 0 && hash[end - 1] === '=') {
    end--
  }

  return hash.slice(0, end).replaceAll('+', '-').replaceAll('/', '_')
}

/** A compressed copy of a file, which the build keeps under {@link VARIANT_DIRECTORY}. */
export interface ManifestVariant {
  /** Base64 SHA-256 of the variant's own bytes. */
  readonly hash: string
  /** Root-relative POSIX path of the variant file. */
  readonly path: string
  readonly size: number
}

/** One servable file, keyed in {@link StaticManifest.files} by its root-relative POSIX path. */
export interface ManifestFile {
  /** Base64 SHA-256 of the file's bytes: its `ETag` and, as `sha256-<hash>`, its subresource integrity value. */
  readonly hash: string
  /** When the file last changed, as an ISO 8601 time to the second. */
  readonly lastModified: string
  readonly size: number
  /** The `Content-Type` the file is served under. */
  readonly type: string
  readonly variants: Readonly<Partial<Record<Encoding, ManifestVariant>>>
}

/** What `static.manifest.json` holds: every file the server may send, and nothing else. */
export interface StaticManifest {
  readonly version: typeof MANIFEST_VERSION
  readonly files: Readonly<Record<string, ManifestFile>>
}

/**
 * ErrStaticManifest is thrown at start-up, or by a request for a file it cannot read, when a root's manifest cannot be
 * served from: it is missing, unreadable, of another version or shape, or a file it lists is missing, of another size,
 * not a regular file, or outside the root.
 *
 * It extends `Error` rather than an `@caffeinejs/http` class so the manifest module, which the build shares, loads
 * nothing of the server.
 */
export class ErrStaticManifest extends Error {
  readonly code = 'ERR_STATIC_MANIFEST'

  constructor(root: string, detail: string, ...solutions: string[]) {
    super(
      errMessage(`Cannot serve "${root}": ${detail}`)
        .solutions(...solutions)
        .reference('@caffeinejs/static', ErrStaticManifest)
        .build(),
    )
    this.name = 'ErrStaticManifest'
  }
}

/** What a site reading a manifest offers for one that is missing or stale. */
export const REBUILD_SOLUTIONS: readonly string[] = [
  'Run buildStatic({ root }) from @caffeinejs/static/build after the front-end build',
  "Use mode: 'scan' in development",
]

/** Refuses a stored representation whose SHA-256 differs from the release inventory. */
export function assertStoredHash(root: string, key: string, actual: string, expected: string): void {
  if (actual !== expected) {
    throw new ErrStaticManifest(
      root,
      `"${key}" changed after the build, its bytes no longer match the manifest's hash`,
      ...REBUILD_SOLUTIONS,
    )
  }
}

/**
 * Parses v1 manifest text. `strict` also requires every field and refuses what `buildStatic` never writes: a timestamp
 * finer than the second, an ill-formed Unicode name, an entry named after the manifest.
 */
export function parseManifest(text: string, root: string, strict = false): StaticManifest {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ErrStaticManifest(root, `${MANIFEST_FILE} is not valid JSON`, ...REBUILD_SOLUTIONS)
  }

  const shape = (detail: string) => new ErrStaticManifest(root, detail, ...REBUILD_SOLUTIONS)

  if (!isObject(parsed)) {
    throw shape(`${MANIFEST_FILE} does not hold an object`)
  }

  if (strict) {
    requireFields(parsed, ['version', 'files'], MANIFEST_FILE, shape)
  }

  if (parsed.version !== MANIFEST_VERSION) {
    throw shape(
      typeof parsed.version === 'number'
        ? `${MANIFEST_FILE} is version ${parsed.version}, and this server reads version ${MANIFEST_VERSION}`
        : `"version" is not a number`,
    )
  }

  if (!isObject(parsed.files)) {
    throw shape(`"files" is not an object`)
  }

  for (const path of Object.keys(parsed.files)) {
    if (strict && path === MANIFEST_FILE) {
      throw shape(`"${path}" is reserved for the release manifest`)
    }

    checkFile(path, parsed.files[path], shape, strict)
  }

  return parsed as unknown as StaticManifest
}

function checkFile(path: string, file: unknown, shape: (detail: string) => ErrStaticManifest, strict: boolean): void {
  const at = `files.${path}`

  if (!isRelativePath(path)) {
    throw shape(`"${at}" is not a relative path under the root`)
  }

  const problem = nameProblem(path, strict)

  if (problem !== undefined) {
    throw shape(problem)
  }

  if (path === VARIANT_DIRECTORY || path.startsWith(`${VARIANT_DIRECTORY}/`)) {
    throw shape(`"${at}" is under the build's own ${VARIANT_DIRECTORY}/`)
  }

  if (!isObject(file)) {
    throw shape(`"${at}" is not an object`)
  }

  if (strict) {
    requireFields(file, ['size', 'hash', 'type', 'lastModified', 'variants'], at, shape)
  }

  checkFields(at, file, shape)

  if (typeof file.type !== 'string' || file.type === '') {
    throw shape(`"${at}.type" is not a string`)
  }

  // Written as Content-Type on every response: a line break would fail each one, or split the header.
  if (!validContentTypeHeader(file.type)) {
    throw shape(`"${at}.type" is not a header value`)
  }

  if (typeof file.lastModified !== 'string' || Number.isNaN(Date.parse(file.lastModified))) {
    throw shape(`"${at}.lastModified" is not an ISO 8601 time`)
  }

  if (strict && new Date(file.lastModified).toISOString().replace(/\.\d{3}Z$/, 'Z') !== file.lastModified) {
    throw shape(`"${at}.lastModified" must be a UTC timestamp to the second, as written by buildStatic`)
  }

  if (!isObject(file.variants)) {
    throw shape(`"${at}.variants" is not an object`)
  }

  for (const [encoding, variant] of Object.entries(file.variants)) {
    const vat = `${at}.variants.${encoding}`

    if (!ENCODINGS.includes(encoding)) {
      throw shape(`"${vat}" is not an encoding this server reads`)
    }

    if (!isObject(variant)) {
      throw shape(`"${vat}" is not an object`)
    }

    if (strict) {
      requireFields(variant, ['size', 'hash', 'path'], vat, shape)
    }

    checkFields(vat, variant, shape)

    // Any other path would send bytes the file's rules never checked, or another file's variant as this one's.
    const expected = variantPath(path, file.hash as string, variant.hash as string, encoding as Encoding)

    if (variant.path !== expected) {
      throw shape(`"${vat}.path" is not "${expected}", the path the build writes it at`)
    }
  }
}

function requireFields(
  record: Record<string, unknown>,
  fields: readonly string[],
  at: string,
  shape: (detail: string) => ErrStaticManifest,
): void {
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) {
      throw shape(`"${at}.${field}" is missing`)
    }
  }
}

/** The fields a file and a variant both carry. */
function checkFields(at: string, value: Record<string, unknown>, shape: (detail: string) => ErrStaticManifest): void {
  if (!Number.isSafeInteger(value.size) || (value.size as number) < 0) {
    throw shape(`"${at}.size" is not a number`)
  }

  if (typeof value.hash !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value.hash)) {
    throw shape(`"${at}.hash" is not a base64 SHA-256`)
  }
}

// A path the build could have written: POSIX segments under the root, none empty, `.` or `..`, and no character a
// header or a file system path would read differently.
function isRelativePath(path: string): boolean {
  return (
    path !== '' &&
    !/[\\\0]/.test(path) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
  )
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Characters the route syntax reads, or a URL path cannot carry: the file could never be reached as itself, or would be
// reached as a pattern.
const SYNTAX: ReadonlyArray<readonly [string, string]> = [
  [':', 'which the router reads as a parameter'],
  ['*', 'which the router reads as a wildcard'],
  ['?', 'which ends a URL path'],
  ['#', 'which ends a URL path'],
  ['\\', 'which a URL path does not carry'],
]

const CONTROL = /\p{Cc}/u

/**
 * Why `path` cannot be a served name, or `undefined`: a character the router or a URL reads as syntax, a control
 * character, or a name not in Unicode NFC, which a URL would spell another way. The build and the manifest reader
 * both apply it.
 */
export function nameProblem(path: string, requireUTF8 = false): string | undefined {
  if (requireUTF8 && !path.isWellFormed()) {
    return `${JSON.stringify(path)} contains ill-formed Unicode`
  }

  for (const [char, why] of SYNTAX) {
    if (path.includes(char)) {
      return `"${printable(path)}" holds "${char}", ${why}`
    }
  }

  if (CONTROL.test(path)) {
    return `"${printable(path)}" holds a control character`
  }

  if (path.normalize('NFC') !== path) {
    return `"${path}" is not in Unicode NFC`
  }

  return undefined
}

// A control character printed as its escape, so the message stays on one line.
function printable(path: string): string {
  return path.replaceAll(/\p{Cc}/gu, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** Whether a content type is nonempty and can be sent as a header value. */
export function validContentTypeHeader(type: string): boolean {
  // Printable Latin-1, excluding C1 controls. The build and manifest reader accept the same values.
  return /^[\x20-\x7e\xa0-\xff]+$/.test(type)
}
