import { readText } from './internal/read_body.js'
import type { FetchyResponse } from './response.js'

/** Turns a response into the operation's value. */
export interface ResponseConverter<T = unknown> {
  convert(response: FetchyResponse): Promise<T>
}

/** The reviver `JSON.parse` takes. */
export type JSONReviver = (this: unknown, key: string, value: unknown) => unknown

export interface JSONResponseConverterOptions {
  /** Handed to `JSON.parse`, such as one that turns ISO 8601 strings into `Date`s. */
  reviver?: JSONReviver
}

/** The default response converter. It parses the body as JSON, and gives `undefined` for an empty one. */
export class JSONResponseConverter implements ResponseConverter {
  readonly #reviver: JSONReviver | undefined

  constructor(options: JSONResponseConverterOptions = {}) {
    this.#reviver = options.reviver
  }

  async convert(response: FetchyResponse): Promise<unknown> {
    if (response.status === 204) {
      return undefined
    }

    const text = await readText(response)

    return text === '' ? undefined : JSON.parse(text, this.#reviver)
  }
}

/** Passes the {@link FetchyResponse} through untouched. */
export const RawResponseConverter: ResponseConverter<FetchyResponse> = {
  convert(response: FetchyResponse): Promise<FetchyResponse> {
    return Promise.resolve(response)
  },
}

/**
 * Reads the body as plain text, treating an empty (204) response as `''`.
 */
export const TextResponseConverter: ResponseConverter<string> = {
  async convert(response: FetchyResponse): Promise<string> {
    if (response.status === 204) {
      return ''
    }

    return readText(response)
  },
}
