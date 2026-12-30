import type { RouteContract } from './contract.js'
import type { SentBy } from './events.js'

/**
 * The `Response` a call answers with, its `json()` typed to what the route returns. When the route sends text, bytes, a
 * file or a stream, `json()` is `unknown`: read `text()`, `bytes()`, `blob()` or `body`.
 */
export type BrewResponse<T> = Omit<Response, 'json'> & { json(): Promise<JSONOf<T>> }

/** The `Response` a call answers with once its status is known, its `json()` typed to the body of that status. */
export type BrewStatusResponse<S extends number, T> = Omit<Response, 'json' | 'status'> & {
  readonly status: S
  json(): Promise<JSONOf<T>>
}

// What `json()` yields for a body typed `T`: `T` as `JSON.stringify` writes it when the server encodes it as JSON, and
// `unknown` when the server sends it as it is. `never` stays `never`, which keeps the open member of `BrewResponseOf`
// narrowable, and `any` stays `any`.
export type JSONOf<T> = 0 extends 1 & T ? T : [Extract<T, Unencoded>] extends [never] ? Serialized<T> : unknown

// What `JSON.stringify` writes for a value typed `T`: a value with a `toJSON()` is what that returns, such as a Date's
// ISO 8601 string, read member by member without calling `toJSON()` again, so a Date it returns is written as `{}`;
// anything else is read member by member.
type Serialized<T> = 0 extends 1 & T
  ? T
  : T extends { toJSON(...args: never[]): infer R }
    ? R extends Date
      ? Record<string, never>
      : Members<R>
    : Members<T>

// An array or an object read member by member. `any`, primitives, branded ones included, and functions stay as they
// are.
type Members<T> = 0 extends 1 & T
  ? T
  : T extends string | number | boolean | bigint | symbol | null | undefined
    ? T
    : T extends (...args: never[]) => unknown
      ? T
      : T extends object
        ? { [K in keyof T]: Serialized<T[K]> }
        : T

// A body the server writes as it is: text, bytes, a file, a stream, a whole `Response`, or a responder that writes its
// own, such as an HTML page. A Node stream is matched by being async iterable, which no JSON value is.
type Unencoded =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream
  | Response
  | AsyncIterable<unknown>
  | { respond(...args: never[]): unknown }

/**
 * What a call answers with: one member per status the route declares, so checking `status` types `json()`. The body of
 * a status it does not declare is `never`.
 *
 * @example
 * ```ts
 * const res = await client.pets({ id: 1 }).get()
 * if (res.status === 404) {
 *   const problem = await res.json() // the 404 schema
 * }
 * ```
 */
export type BrewResponseOf<R extends RouteContract> = [SentBy<R['output']>] extends [never]
  ? AnswerOf<R>
  : AnswerOf<R> & { readonly __events?: SentBy<R['output']> }

type AnswerOf<R extends RouteContract> = [StatusOf<R>] extends [never]
  ? BrewResponse<R['output']>
  : { [S in StatusOf<R>]: BrewStatusResponse<S, R['responses'][S]> }[StatusOf<R>] | BrewResponse<never>

/** The status codes a route declared a response schema for. */
type StatusOf<R extends RouteContract> = Extract<keyof R['responses'], number>
