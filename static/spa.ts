import { isNavigation } from '@caffeinejs/http'

/** The slice of an `IContext` {@link isDocumentRequest} reads. */
export interface DocumentRequestContext {
  readonly req: {
    readonly path: string
    header(key: string): string | undefined
  }
}

/**
 * Whether a wildcard route should answer a request with a single-page application's shell rather than a `404`. With
 * `navigationOnly` set to `false`, only the path decides.
 */
export function isDocumentRequest(ctx: DocumentRequestContext, navigationOnly = true): boolean {
  if (namesAFile(ctx.req.path)) {
    return false
  }

  if (!navigationOnly) {
    return true
  }

  return (
    isNavigation({
      secFetchMode: ctx.req.header('sec-fetch-mode'),
      secFetchDest: ctx.req.header('sec-fetch-dest'),
      accept: ctx.req.header('accept'),
    }) ?? true
  )
}

/** Whether the last path segment carries a file extension other than `.html`. */
function namesAFile(path: string): boolean {
  const lastSegment = path.slice(path.lastIndexOf('/') + 1)
  const dot = lastSegment.lastIndexOf('.')

  if (dot <= 0) {
    return false
  }

  return lastSegment.slice(dot + 1).toLowerCase() !== 'html'
}
