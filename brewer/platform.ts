/** Headers in the shapes `fetch` takes. A name given `undefined` in a record is left out. */
export type HeaderValues = Headers | Record<string, string | undefined> | Array<[string, string]>

/** A body the platform already knows how to send, and that the client passes through untouched. */
export type RawBody = string | FormData | URLSearchParams | Blob | ArrayBuffer | ArrayBufferView | ReadableStream
