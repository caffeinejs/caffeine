import type { RouteContract } from './contract.js'
import type { FormDataOf } from './form.js'
import type { BrewResponseOf } from './response.js'

/** Whether `T` is the open record `InferQuery`/`InferHeaders` fall back to when a route declares no schema. */
type IsOpenRecord<T> = string extends keyof T ? true : false

type IsUnknown<T> = [unknown] extends [T] ? ([T] extends [unknown] ? true : false) : false

/**
 * What a query may hold when the route declares no schema for one. A `Date` goes as its ISO 8601 text and an array as
 * repeated keys, and `undefined` and `null` are left out.
 */
export type OpenQuery = Record<
  string,
  string | number | boolean | Date | null | undefined | ReadonlyArray<string | number | boolean | Date>
>

/** What headers may hold when the route declares no schema for them. A name given `undefined` is left out. */
export type OpenHeaders = Record<string, string | undefined>

type Slot<Name extends string, T, Optional extends boolean> = Optional extends true
  ? { [K in Name]?: T }
  : { [K in Name]: T }

/**
 * What a call takes: the `query`, `headers` and `body` its route declares, beside the options of `RequestInit`. A
 * declared body that is or holds a file goes as a `FormData`, such as `client.$formData(...)` builds.
 */
export type CallInit<R extends RouteContract> = Omit<RequestInit, 'method' | 'body' | 'headers'> &
  Slot<'query', IsOpenRecord<R['query']> extends true ? OpenQuery : R['query'], MayOmit<R['query']>> &
  Slot<'headers', HeadersArg<R['headers']>, MayOmit<R['headers']>> &
  Slot<'body', BodyArg<R['body']>, IsUnknown<R['body']>>

/** Whether a query or headers slot may be left out: nothing is declared for it, or nothing declared is required. */
type MayOmit<T> = IsOpenRecord<T> extends true ? true : AllOptional<T>

// The headers a call sends: the declared ones, and others beside them. The others take the declared value types too, or
// a numeric declared header would leave its own value no type to have.
type HeadersArg<H> = IsOpenRecord<H> extends true ? OpenHeaders : H & Record<string, H[keyof H] | string | undefined>

// What a call sends for a declared body: a file, or a body holding one, only as a multipart form; an object a form
// can carry as itself or as a classic form; anything else as declared. Not distributed: the server reads a union body
// as JSON, whatever its members hold.
type BodyArg<B> = [B] extends [object]
  ? true extends IsFile<B> | HoldsFile<B>
    ? FormDataOf<B>
    : false extends FitsForm<B>
      ? B
      : B | Form<B>
  : B

// A file or a list of files, perhaps left out, and nothing else: to the server, a union with another type, `null`
// included, is not one, and neither is a union of the two. A value typed `any` or `unknown` could hold anything, and
// is not taken for one either.
type IsFile<V> = unknown extends V
  ? false
  : [Exclude<V, undefined>] extends [never]
    ? false
    : [Exclude<V, undefined>] extends [Blob]
      ? true
      : [Exclude<V, undefined>] extends [readonly Blob[]]
        ? true
        : false

// Whether one of a body's own properties is a file: one level, as the server's `hasFileSchema` reads an upload, and
// never in a union, which it does not look inside even when every member holds the same file.
type HoldsFile<B> =
  true extends IsUnion<B> ? false : true extends { [K in keyof B]-?: IsFile<B[K]> }[keyof B] ? true : false

// Whether `T` is a union: some member of it is not the whole.
type IsUnion<T, Whole = T> = T extends unknown ? ([Whole] extends [T] ? false : true) : never

// Whether a classic form can carry the body: every field text, a number or a boolean, which the server coerces, or a
// list of those, sent as a repeated key. Asked of each member of a union.
type FitsForm<B> = B extends readonly unknown[]
  ? false
  : { [K in keyof B]-?: Exclude<B[K], undefined> extends FormField ? true : false }[keyof B]

type FormField = string | number | boolean | ReadonlyArray<string | number | boolean>

// A form beside the object. It names none of the object's keys, so TypeScript tells a literal object from it and
// still refuses a key the object does not declare, `size` and `sort` included. An open record has no keys to name.
type Form<B> =
  IsOpenRecord<B> extends true
    ? URLSearchParams
    : URLSearchParams & { [K in Exclude<keyof B, keyof URLSearchParams>]?: never }

/** Whether every slot of an init is optional, and so whether the argument may be left out entirely. */
type AllOptional<T> = Partial<T> extends T ? true : false

/** The call one verb makes, whose argument is optional when the route requires nothing in it. */
export type VerbCall<R extends RouteContract> = (
  ...args: AllOptional<CallInit<R>> extends true ? [init?: CallInit<R>] : [init: CallInit<R>]
) => Promise<BrewResponseOf<R>>
