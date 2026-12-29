import type { BrewEventOf } from './events.js'
import type { FormDataOf, FormFields } from './form.js'

/**
 * What a client offers at its root beside its routes: reading a download or an event stream, counting the bytes of a
 * stream, and building an upload.
 */
export interface FileHelpers {
  /**
   * Reads a download whole into memory, as a `File`. It is named by {@link FileHelpers.$filename}, else by the last
   * segment of its URL, else `fallback`, which is `download` by default.
   */
  $file(response: Pick<Response, 'headers' | 'url' | 'blob'>, fallback?: string): Promise<File>

  /**
   * The name a download gives itself in its `Content-Disposition`, or `undefined` when it gives none a file could have.
   * Whatever the server wrote, it is a plain file name on any system, never a path.
   */
  $filename(response: Pick<Response, 'headers'>): string | undefined

  /**
   * A stream that passes every chunk through as it is and reports how many bytes have gone through it so far.
   *
   * @example
   * ```ts
   * const counted = res.body!.pipeThrough(client.$progress(loaded => bar.update(loaded / total)))
   * ```
   */
  $progress(onProgress: (loaded: number) => void): TransformStream<Uint8Array, Uint8Array>

  /**
   * A multipart form whose fields the call checks against its route. A list sends each of its items under the field's
   * name, and a field given `undefined` or `null` is left out.
   *
   * @example
   * ```ts
   * await client.pets.photos.post({ body: client.$formData({ caption: 'Rex', photo: file }) })
   * ```
   */
  $formData<T extends FormFields>(values: T): FormDataOf<T>

  /**
   * Reads a response as server-sent events, each as it arrives. Leaving the loop closes the stream.
   *
   * @throws ErrBrewNotEventStream when the response is not an event stream, such as an error.
   *
   * @example
   * ```ts
   * for await (const event of client.$events(res)) { … }
   * ```
   */
  $events<E = { readonly event?: string; readonly data?: unknown }>(
    response: Pick<Response, 'body' | 'headers' | 'status'> & { readonly __events?: E },
  ): AsyncGenerator<BrewEventOf<E>, void, void>
}
