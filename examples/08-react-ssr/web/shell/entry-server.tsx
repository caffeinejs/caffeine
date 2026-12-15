import { renderToReadableStream } from 'react-dom/server'

import { Document, type PageData } from './Document.js'

export interface RenderOptions {
  /** The module scripts the page loads. */
  readonly scripts: readonly string[]
  /** Stops the render: nobody reads the page once the visitor has left. */
  readonly signal: AbortSignal
}

export function renderPage(data: PageData, { scripts, signal }: RenderOptions): Promise<ReadableStream> {
  return renderToReadableStream(<Document {...data} />, { bootstrapModules: [...scripts], signal })
}
