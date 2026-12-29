import { ErrFetchyInvalidFormBody, ErrFetchyInvalidMultipartBody } from './errors.js'
import { isAnyFormData, isFormData, isFormDataLike } from './internal/form_data.js'
import { MediaTypes } from './media_types.js'

// `BodyInit` is a DOM-lib-only type name, unavailable in this package's `lib` set. `RequestInit`
// (the standard Fetch API type) is available via `@types/node`'s ambient fetch globals, so its
// own `body` member type is referenced directly here instead of naming `BodyInit` — this is a
// pointer into the standard type, not a custom one.
type RequestBody = RequestInit['body']

export interface RequestBodyConverter {
  convert(value: unknown): RequestBody

  /**
   * The media type of the body `convert` makes of `value`, or `undefined` when the converter names none. It is sent
   * only when nothing else sets `content-type`.
   */
  contentType?(value: unknown): string | undefined
}

/** True of a value the JSON converter hands to `fetch` untouched rather than stringifying. */
function isNativeBody(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    value instanceof Blob ||
    value instanceof URLSearchParams ||
    ArrayBuffer.isView(value) ||
    isFormData(value) ||
    value instanceof ArrayBuffer ||
    // A runtime without web streams has no global to test against, and every JSON body is tested.
    (typeof ReadableStream === 'function' && value instanceof ReadableStream)
  )
}

/**
 * Sends a value as JSON, and one that `fetch` already takes as a body, such as a string, a `Blob` or a stream, as it
 * is.
 */
export const JSONRequestBodyConverter: RequestBodyConverter = {
  convert(value: unknown): RequestBody {
    if (value === null || value === undefined) {
      return null
    }

    if (isNativeBody(value)) {
      return value as RequestBody
    }

    const json = JSON.stringify(value)

    // A FormData of another implementation, as undici's is, holds no field `JSON.stringify` can see. Tested only once
    // the text is `{}`, so a body with fields pays nothing for it.
    if (json === '{}' && typeof value === 'object' && isFormDataLike(value)) {
      return value
    }

    return json
  },

  // Only what this converter stringified is JSON. A `Blob` carries its own type, `fetch` labels a
  // `URLSearchParams` itself, the transport labels a `FormData` with its boundary, and a string may be
  // anything — claiming JSON for those would be a lie the server acts on. A FormData of another
  // implementation is not told apart here, which every JSON body would pay for: the request builder never
  // asks about a body it hands on as a FormData.
  contentType(value: unknown): string | undefined {
    if (value === null || value === undefined || isNativeBody(value)) {
      return undefined
    }

    return MediaTypes.JSON
  },
}

/**
 * Passes the value through untouched, used when no conversion should happen.
 */
export const RawRequestBodyConverter: RequestBodyConverter = {
  convert(value: unknown): RequestBody {
    return value as RequestBody
  },
}

// Adds a form field the way `@Field()` takes it: `undefined` and `null` add none.
export function appendFormValue(params: URLSearchParams, key: string, value: unknown): void {
  if (value !== undefined && value !== null) {
    params.append(key, String(value))
  }
}

/**
 * Encodes an object, a `Map`, a `URLSearchParams` or an array of `[key, value]` pairs as a form, leaving out
 * `undefined` and `null`. A string, bytes or a stream is sent as it is.
 *
 * @throws {@link ErrFetchyInvalidFormBody} for a value that is no form, such as a number, a `FormData` or a `Date`.
 */
export const FormRequestBodyConverter: RequestBodyConverter = {
  convert(value: unknown): RequestBody {
    if (value === null || value === undefined) {
      return null
    }

    if (value instanceof URLSearchParams) {
      return value.toString()
    }

    if (typeof value === 'string') {
      return value
    }

    if (typeof value !== 'object') {
      throw new ErrFetchyInvalidFormBody('value', value)
    }

    if (isNativeBody(value)) {
      if (isFormData(value)) {
        throw new ErrFetchyInvalidFormBody('form-data')
      }

      return value as RequestBody
    }

    if (isFormDataLike(value)) {
      throw new ErrFetchyInvalidFormBody('form-data')
    }

    const params = new URLSearchParams()

    if (Array.isArray(value)) {
      for (const row of value) {
        if (!Array.isArray(row) || row.length !== 2) {
          throw new ErrFetchyInvalidFormBody('pairs')
        }
      }

      for (const [key, val] of value as [string, unknown][]) {
        appendFormValue(params, key, val)
      }

      return params.toString()
    }

    // A Map holds its pairs where `Object.entries` cannot see them.
    if (value instanceof Map) {
      for (const [key, val] of value as Map<unknown, unknown>) {
        appendFormValue(params, String(key), val)
      }

      return params.toString()
    }

    const entries = Object.entries(value)

    // Only a plain object may have no field at all. A Date, a Set or a class that keeps its values behind getters gives
    // `Object.entries` nothing, and would go out as an empty form.
    if (entries.length === 0 && !isPlainObject(value)) {
      throw new ErrFetchyInvalidFormBody('fields', value)
    }

    for (const [key, val] of entries) {
      appendFormValue(params, key, val)
    }

    return params.toString()
  },

  contentType(value: unknown): string | undefined {
    return value === null || value === undefined ? undefined : MediaTypes.FORM_URL_ENCODED
  },
}

function appendPartValue(form: FormData, name: string, value: unknown): void {
  if (typeof value === 'string' || value instanceof Blob) {
    form.append(name, value)
    return
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    form.append(name, String(value))
    return
  }

  throw new ErrFetchyInvalidMultipartBody(value, name)
}

// Adds a part the way `@Part()` takes it: an array as one part per element, one level deep, and `undefined` or `null`,
// alone or in an array, as no part at all.
export function appendPart(form: FormData, name: string, value: unknown): void {
  for (const element of Array.isArray(value) ? value : [value]) {
    if (element !== undefined && element !== null) {
      appendPartValue(form, name, element)
    }
  }
}

// `Object.entries` reads a Map or a Date as empty, a typed array as its indexes, and a class instance as its own fields
// alone, not what its getters expose. Only a plain object's properties are exactly its parts.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const prototype: unknown = Object.getPrototypeOf(value)

  return prototype === Object.prototype || prototype === null
}

/**
 * Sends a plain object as `multipart/form-data`, one part for each property, as `Part()` takes it. A `FormData` is sent
 * as it is.
 *
 * @throws {@link ErrFetchyInvalidMultipartBody} for any other value, or a property that cannot be a part.
 */
export const MultipartRequestBodyConverter: RequestBodyConverter = {
  convert(value: unknown): RequestBody {
    if (value === null || value === undefined) {
      return null
    }

    if (isAnyFormData(value)) {
      return value
    }

    if (!isPlainObject(value)) {
      throw new ErrFetchyInvalidMultipartBody(value)
    }

    const form = new FormData()

    for (const [name, part] of Object.entries(value)) {
      appendPart(form, name, part)
    }

    return form
  },
}
